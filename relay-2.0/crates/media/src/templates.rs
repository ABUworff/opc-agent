//! 三个内置媒体模板：chart / whiteboard / intro。
//! 纯函数、只依赖 t，不含 Date.now / Math.random，保证确定性。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaTemplate {
    Chart,
    Whiteboard,
    Intro,
}

fn safe(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn page(body: &str, css: &str, script: &str) -> String {
    format!(
        "<!doctype html>\n<html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><style>\nhtml,body{{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#0f1720;color:#e8eef5;\n  font-family:\"Microsoft YaHei\",system-ui,sans-serif}}\n{css}\n</style></head><body>{body}<script>{script}</script></body></html>"
    )
}

fn last_number(text: &str) -> Option<f64> {
    let re = regex::Regex::new(r"-?\d+(?:\.\d+)?").ok()?;
    re.find_iter(text)
        .last()
        .and_then(|m| m.as_str().parse().ok())
}

pub fn build_template(name: MediaTemplate, title: &str, items: &[String]) -> String {
    match name {
        MediaTemplate::Chart => {
            let data: Vec<String> = if items.is_empty() {
                vec!["产品".into(), "增长".into(), "留存".into(), "转化".into()]
            } else {
                items.to_vec()
            };
            let bars = data
                .iter()
                .enumerate()
                .map(|(i, d)| {
                    format!(
                        "<div class=\"col\"><i id=\"b{i}\"></i><span>{}</span></div>",
                        safe(d)
                    )
                })
                .collect::<Vec<_>>()
                .join("");
            // 柱高必须由数值决定；无数字时用固定 55%。
            let nums: Vec<Option<f64>> = data.iter().map(|d| last_number(d)).collect();
            let max = nums
                .iter()
                .flatten()
                .map(|n| n.max(0.0))
                .fold(0.0f64, f64::max)
                .max(1.0);
            let heights: Vec<u32> = nums
                .iter()
                .map(|n| match n {
                    Some(n) => (22.0 + (70.0 * n.max(0.0)) / max).round() as u32,
                    None => 55,
                })
                .collect();
            let anim = heights
                .iter()
                .enumerate()
                .map(|(i, h)| {
                    format!("{{const el=document.getElementById('b{i}');const p=Math.min(1,Math.max(0,(t-0.3-{i}*0.15)/0.8));el.style.height=(p*{h})+'%';}}")
                })
                .collect::<Vec<_>>()
                .join("");
            page(
                &format!("<h1 id=\"t\">{}</h1><div class=\"bars\">{bars}</div>", safe(title)),
                "h1{position:absolute;top:36px;left:48px;margin:0;font-size:40px;opacity:0}\n       .bars{position:absolute;left:48px;right:48px;bottom:60px;height:55%;display:flex;gap:28px;align-items:flex-end}\n       .col{flex:1;display:flex;flex-direction:column;align-items:center;gap:10px;height:100%;justify-content:flex-end}\n       .col i{display:block;width:100%;border-radius:10px 10px 0 0;background:linear-gradient(180deg,#54d6a3,#1f8f6a);height:0}\n       .col span{font-size:18px;color:#a9b8c6}",
                &format!("window.renderAt=(t)=>{{document.querySelector('h1').style.opacity=String(Math.min(1,t/0.5));{anim}}};"),
            )
        }
        MediaTemplate::Whiteboard => {
            let lines: Vec<String> = if items.is_empty() {
                vec![
                    "第一点：先说结论".into(),
                    "第二点：给出证据".into(),
                    "第三点：说明边界".into(),
                ]
            } else {
                items.to_vec()
            };
            let lis = lines
                .iter()
                .enumerate()
                .map(|(i, l)| format!("<li id=\"l{i}\">{}</li>", safe(l)))
                .collect::<Vec<_>>()
                .join("");
            let anim = lines
                .iter()
                .enumerate()
                .map(|(i, _)| {
                    format!("{{const el=document.getElementById('l{i}');const p=Math.min(1,Math.max(0,(t-0.4-{i}*0.5)/0.5));el.style.opacity=String(p);el.style.transform='translateX('+(-12*(1-p))+'px)';}}")
                })
                .collect::<Vec<_>>()
                .join("");
            page(
                &format!("<h1 id=\"t\">{}</h1><ul>{lis}</ul>", safe(title)),
                "body{background:#f7f5ee;color:#1f2937}\n       h1{position:absolute;top:40px;left:56px;margin:0;font-size:38px;border-bottom:4px solid #1f8f6a;padding-bottom:8px;opacity:0;transform:translateY(8px)}\n       ul{position:absolute;top:150px;left:64px;right:64px;margin:0;padding:0;list-style:none}\n       li{font-size:28px;line-height:1.8;opacity:0;transform:translateX(-12px)}",
                &format!("window.renderAt=(t)=>{{const h=document.querySelector('h1');const p0=Math.min(1,t/0.6);\n       h.style.opacity=String(p0);h.style.transform='translateY('+(8*(1-p0))+'px)';{anim}}};"),
            )
        }
        MediaTemplate::Intro => {
            let subtitle = items
                .first()
                .cloned()
                .unwrap_or_else(|| "Relay · 代码即媒体".into());
            page(
                &format!("<div class=\"wrap\"><h1 id=\"t\">{}</h1><p id=\"s\">{}</p></div>", safe(title), safe(&subtitle)),
                ".wrap{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px}\n     body{background:radial-gradient(1200px 600px at 50% 40%,#17324a,#0b1218)}\n     h1{margin:0;font-size:64px;letter-spacing:2px;opacity:0;transform:scale(0.92)}\n     p{margin:0;font-size:20px;color:#8fa3b5;opacity:0}",
                "window.renderAt=(t)=>{const p=Math.min(1,t/0.8);const h=document.querySelector('h1');\n     h.style.opacity=String(p);h.style.transform='scale('+(0.92+0.08*p)+')';\n     const sp=Math.min(1,Math.max(0,(t-0.6)/0.6));const s=document.querySelector('p');s.style.opacity=String(sp);};",
            )
        }
    }
}
