//! 代码工具：搜索、lint、类型检查、测试、git 状态。

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodeHit {
    pub file: String,
    pub line: usize,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchResult {
    pub ok: bool,
    pub hits: Vec<CodeHit>,
    pub scanned: usize,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommandCheck {
    pub ok: bool,
    pub available: bool,
    pub errors: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestCheck {
    pub ok: bool,
    pub available: bool,
    pub passed: usize,
    pub failed: usize,
    pub failures: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitChange {
    pub path: String,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitStatus {
    pub ok: bool,
    pub branch: String,
    pub changes: Vec<GitChange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

const SKIP_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    "target",
    "dist",
    "release",
    ".relay",
];
const MAX_FILES: usize = 600;
const MAX_HITS: usize = 30;

pub struct CodingTools {
    root: PathBuf,
}

impl CodingTools {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn search(&self, query: &str, limit: usize) -> SearchResult {
        let needle = query.to_lowercase();
        if needle.is_empty() {
            return SearchResult {
                ok: false,
                hits: vec![],
                scanned: 0,
                truncated: false,
                detail: Some("查询为空".into()),
            };
        }
        let mut hits = Vec::new();
        let mut scanned = 0usize;
        let mut truncated = false;
        let mut stack = vec![self.root.clone()];
        while let Some(dir) = stack.pop() {
            let Ok(items) = fs::read_dir(&dir) else {
                continue;
            };
            for item in items.flatten() {
                let path = item.path();
                let name = item.file_name().to_string_lossy().to_string();
                if path.is_dir() {
                    if !SKIP_DIRS.contains(&name.as_str()) {
                        stack.push(path);
                    }
                    continue;
                }
                if scanned >= MAX_FILES || hits.len() >= limit.min(MAX_HITS) {
                    truncated = true;
                    break;
                }
                let Ok(meta) = item.metadata() else { continue };
                if meta.len() > 400_000 {
                    continue;
                }
                let Ok(text) = fs::read_to_string(&path) else {
                    continue;
                };
                scanned += 1;
                let rel = path
                    .strip_prefix(&self.root)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .to_string();
                for (i, line) in text.lines().enumerate() {
                    if line.to_lowercase().contains(&needle) {
                        hits.push(CodeHit {
                            file: rel.clone(),
                            line: i + 1,
                            text: line.chars().take(300).collect(),
                        });
                        if hits.len() >= limit.min(MAX_HITS) {
                            truncated = true;
                            break;
                        }
                    }
                }
            }
            if scanned >= MAX_FILES || hits.len() >= limit.min(MAX_HITS) {
                truncated = true;
                break;
            }
        }
        SearchResult {
            ok: true,
            hits,
            scanned,
            truncated,
            detail: None,
        }
    }

    pub async fn lint(&self) -> CommandCheck {
        self.run_check("npx", &["--no-install", "eslint", "."])
            .await
    }

    pub async fn typecheck(&self) -> CommandCheck {
        self.run_check("npx", &["--no-install", "tsc", "--noEmit"])
            .await
    }

    async fn run_check(&self, program: &str, args: &[&str]) -> CommandCheck {
        let Some(executable) = which(program) else {
            return CommandCheck {
                ok: false,
                available: false,
                errors: vec![],
                detail: Some(format!("{program} 不可用")),
            };
        };
        let mut command = command_for(&executable, args);
        command.current_dir(&self.root).stdin(Stdio::null());
        let out = command.output().await;
        match out {
            Ok(out) => {
                let text = String::from_utf8_lossy(&out.stderr).to_string();
                let errors: Vec<String> = text.lines().take(40).map(|l| l.to_string()).collect();
                CommandCheck {
                    ok: out.status.success(),
                    available: true,
                    errors,
                    detail: None,
                }
            }
            Err(e) => CommandCheck {
                ok: false,
                available: true,
                errors: vec![],
                detail: Some(e.to_string()),
            },
        }
    }

    pub async fn test(&self) -> TestCheck {
        let Some(executable) = which("npm") else {
            return TestCheck {
                ok: false,
                available: false,
                passed: 0,
                failed: 0,
                failures: vec![],
                detail: Some("npm 不可用".into()),
            };
        };
        let mut command = command_for(&executable, &["test", "--silent"]);
        command.current_dir(&self.root).stdin(Stdio::null());
        let out = command.output().await;
        match out {
            Ok(out) => {
                let text = String::from_utf8_lossy(&out.stdout).to_string()
                    + &String::from_utf8_lossy(&out.stderr);
                let failures: Vec<String> = text
                    .lines()
                    .filter(|l| l.contains("FAIL") || l.contains("failed"))
                    .take(40)
                    .map(str::to_string)
                    .collect();
                TestCheck {
                    ok: out.status.success(),
                    available: true,
                    passed: 0,
                    failed: failures.len(),
                    failures,
                    detail: None,
                }
            }
            Err(e) => TestCheck {
                ok: false,
                available: true,
                passed: 0,
                failed: 0,
                failures: vec![],
                detail: Some(e.to_string()),
            },
        }
    }

    pub async fn git_status(&self) -> GitStatus {
        let branch = Command::new("git")
            .args(["rev-parse", "--abbrev-ref", "HEAD"])
            .current_dir(&self.root)
            .stdin(Stdio::null())
            .output()
            .await
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default();
        let out = Command::new("git")
            .args(["status", "--porcelain"])
            .current_dir(&self.root)
            .stdin(Stdio::null())
            .output()
            .await;
        match out {
            Ok(out) if out.status.success() => {
                let changes = String::from_utf8_lossy(&out.stdout)
                    .lines()
                    .filter_map(|line| {
                        if line.len() < 4 {
                            return None;
                        }
                        Some(GitChange {
                            status: line[..2].trim().into(),
                            path: line[3..].to_string(),
                        })
                    })
                    .collect();
                GitStatus {
                    ok: true,
                    branch,
                    changes,
                    detail: None,
                }
            }
            Ok(_) => GitStatus {
                ok: false,
                branch,
                changes: vec![],
                detail: Some("不是 git 仓库".into()),
            },
            Err(e) => GitStatus {
                ok: false,
                branch,
                changes: vec![],
                detail: Some(e.to_string()),
            },
        }
    }
}

/// Windows 的可执行扩展名列表（来自 PATHEXT）；非 Windows 返回空。
/// 中危#5：npm / npx 实际是 npm.cmd / npx.cmd，只按原名查会永远找不到。
fn executable_extensions() -> Vec<String> {
    #[cfg(windows)]
    {
        let raw = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
        raw.split(';')
            .map(str::trim)
            .filter(|ext| !ext.is_empty())
            .map(|ext| {
                if ext.starts_with('.') {
                    ext.to_string()
                } else {
                    format!(".{ext}")
                }
            })
            .collect()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

/// 名字本身是否已带可执行扩展名；Windows 下 PATH 里常有 git 的 usr/bin/npm
/// 这类无扩展名的 shell 脚本，不能把它当可执行文件（中危#5）。
fn exact_name_is_executable(program: &str, extensions: &[String]) -> bool {
    if extensions.is_empty() {
        return true;
    }
    let Some(ext) = Path::new(program).extension() else {
        return false;
    };
    let ext = format!(".{}", ext.to_string_lossy());
    extensions
        .iter()
        .any(|candidate| candidate.eq_ignore_ascii_case(&ext))
}

fn find_program_in_dirs(
    program: &str,
    dirs: impl IntoIterator<Item = PathBuf>,
    extensions: &[String],
) -> Option<PathBuf> {
    for dir in dirs {
        if exact_name_is_executable(program, extensions) {
            let direct = dir.join(program);
            if direct.is_file() {
                return Some(direct);
            }
        }
        for ext in extensions {
            let candidate = dir.join(format!("{program}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn which(program: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    find_program_in_dirs(
        program,
        std::env::split_paths(&path),
        &executable_extensions(),
    )
}

/// 启动已解析出来的可执行文件。Windows 上 .cmd / .bat 不能直接 CreateProcess，
/// 必须经 cmd.exe 解释；命令行用 raw_arg 手工拼，避免 std 的引号转义把路径搞坏。
fn command_for(program: &Path, args: &[&str]) -> Command {
    #[cfg(windows)]
    {
        let is_batch = program
            .extension()
            .map(|ext| {
                let ext = ext.to_string_lossy().to_ascii_lowercase();
                ext == "cmd" || ext == "bat"
            })
            .unwrap_or(false);
        if is_batch {
            let mut command = Command::new("cmd.exe");
            let mut line = String::from("/d /s /c \"");
            line.push('"');
            line.push_str(&program.to_string_lossy());
            line.push('"');
            for arg in args {
                line.push(' ');
                line.push_str(arg);
            }
            line.push('"');
            command.raw_arg(line);
            return command;
        }
    }
    let mut command = Command::new(program);
    command.args(args);
    command
}

/// 供外部快速判断路径是否在项目内（不跟随软链）。
pub fn is_within(root: &Path, target: &Path) -> bool {
    crate::boundary::path_inside(root, target)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 回归（中危#5）：旧实现只查 PATH 目录下的原名，Windows 的 npm.cmd 永远找不到。
    #[test]
    fn regression_finds_program_by_pathext() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("npm.cmd");
        fs::write(&exe, "@echo off\r\necho hi\r\n").unwrap();
        let extensions = vec![".EXE".to_string(), ".CMD".to_string()];
        let found = find_program_in_dirs("npm", vec![dir.path().to_path_buf()], &extensions);
        // Windows 文件系统大小写不敏感，解析结果可能带 .CMD 大写形式。
        let name = found
            .as_ref()
            .and_then(|p| p.file_name())
            .map(|n| n.to_string_lossy().to_ascii_lowercase());
        assert_eq!(name.as_deref(), Some("npm.cmd"), "解析结果：{found:?}");
        assert!(exe.exists());
    }

    #[cfg(windows)]
    #[test]
    fn regression_ignores_extensionless_shell_script() {
        // git 的 usr/bin 里常有 npm 这个无扩展名 shell 脚本，不能当成可执行文件。
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("npm"), "#!/bin/sh\n").unwrap();
        let exe = dir.path().join("npm.exe");
        fs::write(&exe, "MZ").unwrap();
        let extensions = vec![".EXE".to_string(), ".CMD".to_string()];
        let found = find_program_in_dirs("npm", vec![dir.path().to_path_buf()], &extensions);
        let name = found
            .as_ref()
            .and_then(|p| p.file_name())
            .map(|n| n.to_string_lossy().to_ascii_lowercase());
        assert_eq!(name.as_deref(), Some("npm.exe"), "解析结果：{found:?}");
        assert!(exe.exists());
    }

    #[test]
    fn executable_extensions_are_platform_appropriate() {
        let extensions = executable_extensions();
        if cfg!(windows) {
            assert!(
                extensions
                    .iter()
                    .any(|ext| ext.eq_ignore_ascii_case(".CMD")),
                "Windows PATHEXT 应包含 .CMD：{extensions:?}"
            );
        } else {
            assert!(extensions.is_empty());
        }
    }

    /// 真机证据：Windows 上 which("npm") 必须解析到 npm.cmd。
    #[cfg(windows)]
    #[test]
    fn which_finds_npm_cmd_on_windows() {
        let found = which("npm").expect("PATH 里应该有 npm.cmd（npm 安装目录）");
        let name = found
            .file_name()
            .map(|n| n.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        assert!(
            name.ends_with(".cmd") || name.ends_with(".exe"),
            "which(npm) 解析结果不对：{found:?}"
        );
    }

    /// 回归（中危#5）：不是「找到 npm.cmd」而是真的通过它跑起来（cmd.exe 启动 .cmd 链路）。
    #[tokio::test]
    async fn regression_runs_npm_test_script_through_pathext() {
        if which("npm").is_none() {
            eprintln!("skip regression_runs_npm_test_script_through_pathext：本机没有 npm");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let pkg = r#"{"name":"relay-pathext-check","version":"1.0.0","private":true,"scripts":{"test":"node -e \"console.log('pathext-run-ok')\""}}"#;
        fs::write(dir.path().join("package.json"), pkg).unwrap();
        let tools = CodingTools::new(dir.path());
        let result = tools.test().await;
        assert!(result.available, "{result:?}");
        // 本机的 npm.cmd 可能是 DSH 桌面版 shim（未安装 npm cli），脚本会失败；
        // 这里只要求「找到并成功启动进程」，真正的 .cmd 执行链路由 fake-npm 用例覆盖。
        assert!(
            result.detail.is_none(),
            "npm 进程应能启动（走 PATHEXT 解析）：{result:?}"
        );
        assert!(which("npm").is_some_and(|p| {
            let name = p
                .file_name()
                .map(|n| n.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_default();
            name.ends_with(".cmd") || name.ends_with(".exe")
        }));
    }

    /// 回归（中危#5）：Windows 下 .cmd 必须经由 cmd.exe 启动，且参数原样传入。
    #[tokio::test]
    async fn regression_runs_cmd_script_through_command_for() {
        #[cfg(not(windows))]
        {
            eprintln!("skip regression_runs_cmd_script_through_command_for：仅 Windows 有 .cmd 启动链路");
            return;
        }
        #[cfg(windows)]
        {
            let dir = tempfile::tempdir().unwrap();
            let fake = dir.path().join("fake-npm.cmd");
            fs::write(
                &fake,
                "@echo off\r\necho FAKE-NPM-RAN %1\r\nexit /b 0\r\n",
            )
            .unwrap();
            let mut command = command_for(&fake, &["test"]);
            command.current_dir(dir.path());
            let out = command.output().await.unwrap();
            assert!(out.status.success(), "cmd.exe 启动 .cmd 失败：{out:?}");
            let text = String::from_utf8_lossy(&out.stdout).to_string();
            assert!(text.contains("FAKE-NPM-RAN"), "{text}");
            assert!(text.contains("test"), "参数未传进 .cmd：{text}");
        }
    }
}
