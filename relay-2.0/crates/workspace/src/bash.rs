//! 受限命令执行：cwd 锁在会话沙箱，命令白名单 + 危险模式拒绝，
//! 环境变量净化、输出截断、超时中断、并发上限 2。
//!
//! Linux 版：用 `bash --noprofile --norc -c` 执行（旧版为 pwsh）。

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use tokio::sync::Semaphore;

const MAX_OUT: usize = 256 * 1024;
pub const DEFAULT_TIMEOUT: u64 = 30_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BashResult {
    pub ok: bool,
    pub command: String,
    pub cwd: String,
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
    pub ms: i64,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub denied: Option<String>,
}

const ALLOW_FIRST: &[&str] = &[
    "node",
    "npm",
    "npx",
    "git",
    "ls",
    "cat",
    "pwd",
    "echo",
    "grep",
    "head",
    "tail",
    "wc",
    "which",
    "stat",
    "file",
    "dir",
    "get-location",
    "get-content",
    "get-childitem",
    "where",
    "type",
    "write-output",
    "get-command",
];

const GIT_READ_ONLY: &[&str] = &[
    "status",
    "log",
    "diff",
    "show",
    "branch",
    "rev-parse",
    "ls-files",
    "remote",
    "describe",
];

/// git branch 允许的只读参数：其余以 - 开头的参数（-d/-D/-m/-M/-f/--force/
/// --delete/--move/-u 等）都会删改分支，一律拒绝（中危#4）。
const GIT_BRANCH_SAFE_FLAGS: &[&str] = &[
    "-a",
    "-r",
    "-v",
    "-vv",
    "--list",
    "--all",
    "--remotes",
    "--show-current",
    "--contains",
    "--no-contains",
    "--merged",
    "--no-merged",
    "--points-at",
    "--sort",
    "--format",
    "--no-color",
    "--column",
    "--no-column",
    "-i",
    "--ignore-case",
    "--abbrev",
    "--omit-empty",
];

/// git remote 的只读动作：add / remove / rm / rename / set-url / set-head /
/// set-branches / prune / update 会改写远端配置，全部拒绝。
const GIT_REMOTE_SAFE: &[&str] = &["show", "get-url", "-v", "--verbose"];

/// npm run 只允许这些"只读校验"脚本：跑测试/类型检查/构建产物，不改依赖清单，
/// 也不执行用户自定义的任意脚本（中危#4）。
const NPM_SAFE_SCRIPTS: &[&str] = &["test", "lint", "build", "typecheck", "check", "check:types"];

/// npx 只允许本地已安装的只读工具；必须带 --no-install，禁止临时下载执行远程包。
const NPX_SAFE_TOOLS: &[&str] = &["eslint", "tsc", "typescript", "vitest", "jest"];

struct DenyRule {
    re: Regex,
    reason: &'static str,
}

fn deny_rules() -> &'static Vec<DenyRule> {
    static RULES: OnceLock<Vec<DenyRule>> = OnceLock::new();
    RULES.get_or_init(|| {
        let mk = |pattern: &str, reason: &'static str| DenyRule {
            re: Regex::new(pattern).expect("deny regex"),
            reason,
        };
        vec![
            mk(r"remove-item|\bdel\b|\berase\b|\brd\s+/s|\brmdir\b|\bformat\b|\brm\b|\bunlink\b|\bshred\b", "删除类命令被禁止"),
            mk(r"\breg\s+(add|delete)|set-itemproperty|new-itemproperty", "注册表写入被禁止"),
            mk(r"invoke-webrequest|\biwr\b|\bcurl\b|\bwget\b|start-bitstransfer", "网络下载被禁止"),
            mk(r"start-process|cscript|wscript|\bcomobject\b|new-object\s+-comobject", "进程/COM 启动被禁止"),
            mk(r"base64\s+-d|frombase64string", "编码载荷被禁止"),
            mk(r"net\s+user|\bsc\s+create|schtasks|shutdown|taskkill|stop-process|\bkill\b|\bpkill\b", "系统管理命令被禁止"),
            mk(r"c:\\windows|c:\\program files|\\appdata\\|relay\.db|/etc/|/proc/|/sys/|\.ssh/|/root/", "系统/账本路径被禁止"),
            mk(r">\s*[a-z]:\\", "写入沙箱外的绝对路径被禁止"),
            mk(r"\.\.[\\/]", "命令包含上级目录引用（..），被禁止"),
            mk(r"(^|[\\/])\.\.([\\/]|$)", "命令包含上级目录引用（..），被禁止"),
            mk(r"(^|[^0-9&])>\s*[^&|]", "禁止用重定向 / 写文件命令改工作区文件，请改用 write(target:\"coding\")"),
            mk(r"\b(out-file|set-content|add-content|tee)\b", "禁止用重定向 / 写文件命令改工作区文件，请改用 write(target:\"coding\")"),
            mk(r"\bsed\s+-i\b|\b(cp|mv|copy|move|rename-item)\b", "禁止用 cp / mv / sed -i 改工作区文件，请改用 write(target:\"coding\")"),
        ]
    })
}

/// 单个参数是否像绝对路径：Linux 的 /x、UNC 的 //server 与 Windows 的盘符绝对路径。
fn is_absolute_path_like(token: &str) -> bool {
    let t = token.trim_matches(|c| c == '"' || c == '\'' || c == '\u{60}');
    if t.is_empty() {
        return false;
    }
    // Unix 绝对路径与双斜杠 UNC。
    if t.starts_with('/') || t.starts_with("\\\\") {
        return true;
    }
    let bytes = t.as_bytes();
    // Windows 盘符：C:、C:\x、C:/x。拦的是"盘符 + 分隔符"，避免把普通参数误判成路径。
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return bytes.len() == 2 || matches!(bytes[2], b'\\' | b'/');
    }
    false
}

/// 参数里的 --opt=盘符路径 这种写法也要查等号右边（中危#4）。
fn token_has_absolute_path(token: &str) -> bool {
    let t = token.trim_matches(|c| c == '"' || c == '\'' || c == '\u{60}');
    if is_absolute_path_like(t) {
        return true;
    }
    match t.split_once('=') {
        Some((_, value)) => is_absolute_path_like(value),
        None => false,
    }
}

fn git_branch_flag_safe(flag: &str) -> bool {
    if GIT_BRANCH_SAFE_FLAGS.contains(&flag) {
        return true;
    }
    // --sort=-creatordate / --format=%H / --merged=main 这类带值的长参数。
    match flag.split_once('=') {
        Some((name, _)) => GIT_BRANCH_SAFE_FLAGS.contains(&name),
        None => false,
    }
}

fn git_deny_reason(args: &[&str]) -> Option<String> {
    let sub = args.first().copied().unwrap_or("");
    if !GIT_READ_ONLY.contains(&sub) {
        return Some(format!("git {sub} 不在只读子命令白名单内"));
    }
    match sub {
        "branch" => {
            for flag in &args[1..] {
                if flag.starts_with('-') && !git_branch_flag_safe(flag) {
                    return Some(format!(
                        "git branch {flag} 会删改分支，被禁止（只允许列表类参数）"
                    ));
                }
            }
            None
        }
        "remote" => match args.get(1).copied() {
            None => None,
            Some(verb) if GIT_REMOTE_SAFE.contains(&verb) => None,
            Some(verb) => Some(format!(
                "git remote {verb} 会改写远端配置，被禁止（只允许 show / -v / get-url）"
            )),
        },
        _ => None,
    }
}

/// npm / npx 只放行只读校验动作；理由：agent 只需要跑 lint / typecheck / test /
/// build 看结果，安装依赖、发布、执行任意脚本都可能改工作区或拉起外部代码。
fn npm_deny_reason(program: &str, args: &[&str]) -> Option<String> {
    if program == "npx" {
        if !args.contains(&"--no-install") {
            return Some("npx 必须带 --no-install（禁止临时下载执行远程包）".into());
        }
        return match args.iter().find(|arg| !arg.starts_with('-')) {
            Some(tool) if NPX_SAFE_TOOLS.contains(tool) => None,
            Some(tool) => Some(format!(
                "npx {tool} 不在只读工具白名单内（eslint / tsc / vitest / jest）"
            )),
            None => Some("npx 必须指定只读工具（eslint / tsc / vitest / jest）".into()),
        };
    }
    let Some(sub) = args.first().copied() else {
        return Some("npm 必须带子命令".into());
    };
    match sub {
        "--version" | "-v" | "ls" | "list" | "test" => None,
        "run" => match args.get(1).copied() {
            // npm run 不带脚本名只列出 scripts。
            None => None,
            Some(script) if NPM_SAFE_SCRIPTS.contains(&script) => None,
            Some(script) => Some(format!(
                "npm run {script} 不在只读脚本白名单内（test / lint / build / typecheck / check）"
            )),
        },
        _ => Some(format!(
            "npm {sub} 不在只读子命令白名单内（ls / test / run test|lint|build|typecheck）"
        )),
    }
}

/// 白名单外 / 危险模式直接拒绝；这是沙箱的第一层，cwd 与路径锁是第二层。
pub fn bash_deny_reason(command: &str) -> Option<String> {
    let cmd = command.trim();
    if cmd.is_empty() {
        return Some("命令为空".into());
    }
    let lower = cmd.to_lowercase();
    for rule in deny_rules() {
        if rule.re.is_match(&lower) {
            return Some(rule.reason.into());
        }
    }
    // 绝对路径参数：Linux 的 /、UNC 的 //，以及 Windows 的盘符绝对路径。
    for token in cmd.split_whitespace() {
        if token_has_absolute_path(token) {
            return Some("命令包含绝对路径，被禁止".into());
        }
    }
    let tokens: Vec<&str> = lower.split_whitespace().collect();
    let first = tokens
        .first()
        .copied()
        .unwrap_or("")
        .trim_start_matches("./");
    if !ALLOW_FIRST.contains(&first) {
        return Some(format!("命令 {first} 不在白名单内"));
    }
    let args = &tokens[1..];
    match first {
        "git" => git_deny_reason(args),
        "npm" | "npx" => npm_deny_reason(first, args),
        _ => None,
    }
}

pub struct BashTools {
    sandbox: PathBuf,
    semaphore: Arc<Semaphore>,
    deny: Option<String>,
}

impl BashTools {
    pub fn new(sandbox: impl Into<PathBuf>) -> Self {
        Self {
            sandbox: sandbox.into(),
            semaphore: Arc::new(Semaphore::new(2)),
            deny: None,
        }
    }

    /// 绑定项目但未授权/已撤销时传入错误文案：命令直接拒绝、不落盘。
    pub fn with_deny(sandbox: impl Into<PathBuf>, deny: impl Into<String>) -> Self {
        Self {
            sandbox: sandbox.into(),
            semaphore: Arc::new(Semaphore::new(2)),
            deny: Some(deny.into()),
        }
    }

    pub async fn run(&self, command: &str, timeout_ms: u64) -> BashResult {
        let cwd = self.sandbox.clone();
        let cwd_display = cwd.to_string_lossy().to_string();
        let deny_now = self.deny.clone();
        if let Some(reason) = deny_now {
            return denied_result(command, &cwd_display, reason, true);
        }
        if let Some(reason) = bash_deny_reason(command) {
            return denied_result(command, &cwd_display, reason, true);
        }
        let _ = std::fs::create_dir_all(&cwd);
        let permit = match self.semaphore.clone().try_acquire_owned() {
            Ok(p) => p,
            Err(_) => {
                return denied_result(command, &cwd_display, "并发命令已达上限（2）".into(), false)
            }
        };
        let started = now_ms();
        let timeout = DurationMs(timeout_ms.clamp(1_000, 120_000));

        let mut cmd = build_command(&cwd, command);
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);

        let child = match cmd.into_timeout(timeout).await {
            TimedOut::Ok(output) => output,
            TimedOut::Timeout => {
                drop(permit);
                return BashResult {
                    ok: false,
                    command: command.to_string(),
                    cwd: cwd_display,
                    code: -1,
                    stdout: String::new(),
                    stderr: format!("命令超时（{}ms）", timeout.0),
                    ms: now_ms() - started,
                    truncated: false,
                    denied: None,
                };
            }
            TimedOut::Err(e) => {
                drop(permit);
                return BashResult {
                    ok: false,
                    command: command.to_string(),
                    cwd: cwd_display,
                    code: -1,
                    stdout: String::new(),
                    stderr: format!("命令执行失败：{e}"),
                    ms: now_ms() - started,
                    truncated: false,
                    denied: None,
                };
            }
        };
        drop(permit);

        let code = child.status.code().unwrap_or(-1);
        let (stdout, t1) = truncate_utf8(&child.stdout);
        let (stderr, t2) = truncate_utf8(&child.stderr);
        BashResult {
            ok: code == 0,
            command: command.to_string(),
            cwd: cwd_display,
            code,
            stdout,
            stderr,
            ms: now_ms() - started,
            truncated: t1 || t2,
            denied: None,
        }
    }

    pub fn sandbox(&self) -> &Path {
        &self.sandbox
    }
}

/// 按平台组装解释器：Unix 用 bash，Windows 用 cmd.exe（环境已 env_clear，
/// Windows 下必须把 cmd.exe 依赖的最小环境补回来，否则子进程起不来）。
fn build_command(cwd: &Path, command: &str) -> tokio::process::Command {
    #[cfg(unix)]
    let mut cmd = {
        let mut c = tokio::process::Command::new("bash");
        c.args(["--noprofile", "--norc", "-c", command]);
        c
    };
    #[cfg(windows)]
    let mut cmd = {
        // /d 跳过 AutoRun 脚本，/s 保留 /c 之后的引号语义。
        let mut c = tokio::process::Command::new("cmd.exe");
        c.args(["/d", "/s", "/c", command]);
        c
    };
    cmd.current_dir(cwd).env_clear();

    #[cfg(unix)]
    {
        cmd.env(
            "PATH",
            std::env::var("PATH").unwrap_or_else(|_| "/usr/local/bin:/usr/bin:/bin".into()),
        )
        .env(
            "HOME",
            std::env::var("HOME").unwrap_or_else(|_| "/tmp".into()),
        )
        .env(
            "LANG",
            std::env::var("LANG").unwrap_or_else(|_| "C.UTF-8".into()),
        )
        .env("TERM", "dumb");
    }

    #[cfg(windows)]
    {
        for key in [
            "SystemRoot",
            "SystemDrive",
            "windir",
            "ComSpec",
            "PATHEXT",
            "TEMP",
            "TMP",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "HOMEDRIVE",
            "HOMEPATH",
        ] {
            if let Ok(value) = std::env::var(key) {
                cmd.env(key, value);
            }
        }
        cmd.env("PATH", std::env::var("PATH").unwrap_or_default())
            .env("TERM", "dumb");
    }

    cmd.env(
        "NODE_ENV",
        std::env::var("NODE_ENV").unwrap_or_else(|_| "development".into()),
    );
    cmd
}

fn denied_result(command: &str, cwd: &str, reason: String, denied: bool) -> BashResult {
    BashResult {
        ok: false,
        command: command.to_string(),
        cwd: cwd.to_string(),
        code: -1,
        stdout: String::new(),
        stderr: reason.clone(),
        ms: 0,
        truncated: false,
        denied: if denied { Some(reason) } else { None },
    }
}

fn truncate_utf8(data: &[u8]) -> (String, bool) {
    let truncated = data.len() > MAX_OUT;
    let slice = if truncated { &data[..MAX_OUT] } else { data };
    let text = String::from_utf8_lossy(slice).to_string();
    (text, truncated)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Clone, Copy)]
struct DurationMs(u64);

enum TimedOut {
    Ok(std::process::Output),
    Timeout,
    Err(std::io::Error),
}

trait IntoTimeout {
    async fn into_timeout(self, ms: DurationMs) -> TimedOut;
}

impl IntoTimeout for tokio::process::Command {
    async fn into_timeout(mut self, ms: DurationMs) -> TimedOut {
        let fut = self.output();
        match tokio::time::timeout(std::time::Duration::from_millis(ms.0), fut).await {
            Ok(Ok(out)) => TimedOut::Ok(out),
            Ok(Err(e)) => TimedOut::Err(e),
            Err(_) => TimedOut::Timeout,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn denies_dangerous_commands() {
        for cmd in [
            "rm -rf .",
            "curl http://example.com",
            "cat ../../etc/passwd",
            "cat /etc/passwd",
            "echo hi > file.txt",
            "sed -i 's/a/b/' f.txt",
            "cp a b",
            "git push",
            "python -c 'x'",
            "bash -c 'rm x'",
        ] {
            assert!(bash_deny_reason(cmd).is_some(), "should deny: {cmd}");
        }
    }

    #[test]
    fn allows_read_only_commands() {
        for cmd in [
            "echo hello",
            "ls -la",
            "cat package.json",
            "git status",
            "node --version",
            "grep -R todo .",
        ] {
            assert!(
                bash_deny_reason(cmd).is_none(),
                "should allow: {cmd} -> {:?}",
                bash_deny_reason(cmd)
            );
        }
    }

    #[tokio::test]
    async fn runs_allowed_command_in_sandbox() {
        let dir = tempfile::tempdir().unwrap();
        let tools = BashTools::new(dir.path());
        let out = tools.run("echo hello", 5_000).await;
        assert!(out.ok, "stderr: {}", out.stderr);
        assert_eq!(out.stdout.trim(), "hello");
        assert_eq!(out.cwd, dir.path().to_string_lossy());
    }

    #[tokio::test]
    async fn rejects_on_run() {
        let dir = tempfile::tempdir().unwrap();
        let tools = BashTools::new(dir.path());
        let out = tools.run("rm -rf .", 5_000).await;
        assert!(!out.ok);
        assert!(out.denied.is_some());
    }

    /// 子进程的工作目录必须是沙箱：Unix 用 pwd，Windows 用 cd 打印当前目录。
    #[tokio::test]
    async fn reports_sandbox_as_cwd() {
        let dir = tempfile::tempdir().unwrap();
        let tools = BashTools::new(dir.path());
        let command = if cfg!(windows) { "echo %CD%" } else { "pwd" };
        let out = tools.run(command, 5_000).await;
        assert!(out.ok, "stderr: {}", out.stderr);
        assert!(
            same_dir(Path::new(out.stdout.trim()), dir.path()),
            "cwd 未锁在沙箱：{:?}",
            out.stdout
        );
    }

    fn same_dir(a: &Path, b: &Path) -> bool {
        let norm = |p: &Path| {
            let canon = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
            canon.to_string_lossy().replace('\\', "/").to_lowercase()
        };
        norm(a) == norm(b)
    }

    /// 回归（中危#4）：旧实现只拦 / 开头的绝对路径，cat C:\secret 能直接读盘。
    #[test]
    fn regression_denies_windows_absolute_paths() {
        for cmd in [
            r"cat C:\secret.txt",
            r"type C:/Windows/win.ini",
            r"cat \\server\share\secret",
            r#"type "C:\Users\me\.ssh\id_rsa""#,
            r"cat C:",
            r"ls --dir=C:\Windows",
        ] {
            assert!(
                bash_deny_reason(cmd).is_some(),
                "should deny windows absolute path: {cmd}"
            );
        }
    }

    /// 回归（中危#4）：分支/远端列表类只读参数仍要放行，避免误伤正常排查。
    #[test]
    fn regression_allows_readonly_git_subcommands() {
        for cmd in [
            "git branch",
            "git branch -a",
            "git branch -v",
            "git branch --show-current",
            "git branch --sort=-creatordate",
            "git remote -v",
            "git remote show origin",
            "git remote get-url origin",
            "git status",
            "git log --oneline -5",
            "git diff --stat",
        ] {
            assert!(
                bash_deny_reason(cmd).is_none(),
                "should allow: {cmd} -> {:?}",
                bash_deny_reason(cmd)
            );
        }
    }

    /// 回归（中危#4）：旧实现把 branch/remote 整个当只读放行，-D 删分支、
    /// remote add 换远端都能过。
    #[test]
    fn regression_denies_destructive_git_subcommands() {
        for cmd in [
            "git branch -D main",
            "git branch -d old",
            "git branch -m old new",
            "git branch --delete old",
            "git branch -f x HEAD",
            "git push",
            "git reset --hard",
            "git clean -fdx",
            "git checkout -- .",
            "git switch main",
            "git remote add origin https://example.com/x.git",
            "git remote set-url origin https://example.com/y.git",
            "git remote prune origin",
            "git remote remove origin",
            "git stash",
            "git merge main",
        ] {
            assert!(
                bash_deny_reason(cmd).is_some(),
                "should deny destructive git: {cmd}"
            );
        }
    }

    /// 回归（中危#4）：npm/npx 任意脚本可拉起外部代码，只放行只读校验动作。
    #[test]
    fn regression_npm_only_readonly_scripts() {
        for cmd in [
            "npm test",
            "npm run build",
            "npm run lint",
            "npm run typecheck",
            "npm --version",
            "npm ls",
            "npx --no-install eslint .",
            "npx --no-install tsc --noEmit",
        ] {
            assert!(
                bash_deny_reason(cmd).is_none(),
                "should allow: {cmd} -> {:?}",
                bash_deny_reason(cmd)
            );
        }
        for cmd in [
            "npm install",
            "npm i lodash",
            "npm ci",
            "npm publish",
            "npm exec evil",
            "npm run deploy",
            "npm run postinstall",
            "npx eslint .",
            "npx --yes create-react-app x",
            "npx --no-install cowsay hi",
            r"npm --prefix=D:\x run build",
        ] {
            assert!(
                bash_deny_reason(cmd).is_some(),
                "should deny npm/npx: {cmd}"
            );
        }
    }
}
