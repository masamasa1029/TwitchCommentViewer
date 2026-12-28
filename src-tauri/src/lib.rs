//! Twitch Comment ViewerのRust側。
//!
//! 用語ガイド:
//!   コマンド : 画面側（HTML/CSS/JavaScript）からinvokeで呼べるRustの関数。
//!   login    : TwitchのチャンネルID文字列（例: k4sen）。
//!   GraphQL  : TwitchのWeb版が使っている問い合わせ方式。
//!              チャンネル情報（配信中か・視聴者数・フォロワー数など）を引く。
//!
//! HTTPの問い合わせ（チャンネル情報・過去コメント・外部エモート表）は
//! ブラウザのCORS制限を受けないRust側で行い、結果だけを画面側へ渡す。
//! コメント本体のIRC（WebSocket）は画面側がTwitchへ直接つなぐ。
//! 自前のサーバーは一切使わない。

use serde_json::{json, Value};
use std::time::Duration;
use tauri::WebviewWindow;
use tauri_plugin_opener::OpenerExt;

const APP_USER_AGENT: &str = "TwitchCommentViewer/0.1.7";
/// TwitchのWeb版が名乗るClient-Id（GraphQLの問い合わせに必要）。
const TWITCH_WEB_CLIENT_ID: &str = "kimne78kx3ncx6brgo4mv6wki5h1ko";
/// チャンネル情報の問い合わせ文。画面側（bridge.js）と同じものを使うこと。
const CHANNEL_INFO_QUERY: &str = "query($login:String!){user(login:$login){id login displayName profileImageURL(width:70) followers{totalCount} stream{id viewersCount createdAt}}}";
/// 過去コメントの取得件数。画面側（bridge.js）と同じ値にすること。
const RECENT_MESSAGES_LIMIT: u32 = 100;

/// HTTPクライアントを作る。
fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(APP_USER_AGENT)
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|error| format!("HTTPクライアントを作れなかった: {error}"))
}

/// JSON窓口へGETで問い合わせる。失敗したらNoneを返す版。
/// エモート表のように、取れなくても表示を続けられるものに使う。
async fn fetch_json_or_none(client: &reqwest::Client, url: &str) -> Option<Value> {
    let response = client
        .get(url)
        .header("Accept", "application/json")
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    response.json::<Value>().await.ok()
}

/// loginからチャンネル情報を引く。
/// 画面側で使う形への変換は、Web版と共通のlogic.js側で行うため、
/// ここではGraphQLのuserオブジェクトをそのまま返す。
#[tauri::command]
async fn resolve_channel(login: String) -> Result<Value, String> {
    let response = build_http_client()?
        .post("https://gql.twitch.tv/gql")
        .header("Client-Id", TWITCH_WEB_CLIENT_ID)
        .header("Accept", "application/json")
        .json(&json!({
            "query": CHANNEL_INFO_QUERY,
            "variables": { "login": login }
        }))
        .send()
        .await
        .map_err(|error| format!("Twitchへの問い合わせが失敗した: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Twitchへの問い合わせが失敗した（HTTP {}）",
            response.status().as_u16()
        ));
    }
    let result = response
        .json::<Value>()
        .await
        .map_err(|error| format!("Twitchの応答を読めなかった: {error}"))?;
    let user = &result["data"]["user"];
    if user.is_null() {
        return Err("チャンネルが見つからなかった".to_string());
    }
    Ok(user.clone())
}

/// URLのパスに入れる文字列を最低限エンコードする。
/// loginは英数字とアンダースコアが基本なので、
/// それ以外だけを%XX形式へ変換する。
fn urlencoding(text: &str) -> String {
    let mut encoded = String::new();
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(byte as char);
            }
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

/// 直近のコメント（過去分）を、IRCの行の並びとして取得する。
/// Twitch本体には過去コメントの窓口が無いため、
/// 公開されている取得サービス（recent-messages.robotty.de）を使う。
/// 取れなかった場合は空を返し、新着コメントの表示だけ続ける。
#[tauri::command]
async fn fetch_recent_messages(login: String) -> Vec<String> {
    let Ok(client) = build_http_client() else {
        return Vec::new();
    };
    let url = format!(
        "https://recent-messages.robotty.de/api/v2/recent-messages/{}?limit={}",
        urlencoding(&login),
        RECENT_MESSAGES_LIMIT
    );
    let Some(result) = fetch_json_or_none(&client, &url).await else {
        return Vec::new();
    };
    result["messages"]
        .as_array()
        .map(|messages| {
            messages
                .iter()
                .filter_map(|message| message.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// 7TV / BetterTTV / FrankerFaceZ のエモート表の材料を取得する。
/// 並びは画面側（bridge.js）のemoteTableSourcesと同じ順で、
/// 取れなかったサービスはnullになる。
/// 名前→画像URLの表への変換は、Web版と共通のlogic.js側で行う。
#[tauri::command]
async fn fetch_emote_table(channel_id: String) -> Vec<Option<Value>> {
    let encoded_channel_id = urlencoding(&channel_id);
    let urls = [
        "https://7tv.io/v3/emote-sets/global".to_string(),
        format!("https://7tv.io/v3/users/twitch/{encoded_channel_id}"),
        "https://api.betterttv.net/3/cached/emotes/global".to_string(),
        format!("https://api.betterttv.net/3/cached/users/twitch/{encoded_channel_id}"),
        "https://api.frankerfacez.com/v1/set/global".to_string(),
        format!("https://api.frankerfacez.com/v1/room/id/{encoded_channel_id}"),
    ];
    let Ok(client) = build_http_client() else {
        return urls.iter().map(|_| None).collect();
    };
    // 6件を並行して取得する（直列だと遅いサービスに引きずられる）。
    let mut handles = Vec::new();
    for url in urls {
        let client_for_task = client.clone();
        handles.push(tauri::async_runtime::spawn(async move {
            fetch_json_or_none(&client_for_task, &url).await
        }));
    }
    let mut results = Vec::new();
    for handle in handles {
        results.push(handle.await.ok().flatten());
    }
    results
}

/// ウィンドウを最前面に固定するかどうかを切り替える。
#[tauri::command]
fn set_always_on_top(window: WebviewWindow, should_stay_on_top: bool) {
    let _ = window.set_always_on_top(should_stay_on_top);
}

/// ウィンドウの大きさと位置を初期状態（480x820、画面中央）へ戻す。
/// 閉じたときの大きさはwindow-stateプラグインが保存しているため、
/// ここで戻した状態が次回起動時にも使われる。
#[tauri::command]
fn reset_window_state(window: WebviewWindow) -> Result<(), String> {
    window
        .set_size(tauri::LogicalSize::new(480.0, 820.0))
        .map_err(|error| format!("ウィンドウの大きさを戻せなかった: {error}"))?;
    window
        .center()
        .map_err(|error| format!("ウィンドウを中央へ戻せなかった: {error}"))?;
    Ok(())
}

/// チャンネルページを既定ブラウザで開く。
#[tauri::command]
fn open_twitch_channel(app: tauri::AppHandle, login: String) {
    let is_valid_login = !login.is_empty()
        && login
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '_');
    if is_valid_login {
        let _ = app
            .opener()
            .open_url(format!("https://www.twitch.tv/{login}"), None::<&str>);
    }
}

/// コメント中のURLを既定のブラウザで開く。
/// http / https 以外のスキームは開かない。
#[tauri::command]
fn open_external_url(app: tauri::AppHandle, url: String) {
    let is_web_url = (url.starts_with("https://") || url.starts_with("http://"))
        && !url.chars().any(|character| character.is_control() || character == ' ');
    if is_web_url {
        let _ = app.opener().open_url(url, None::<&str>);
    }
}

/// アプリを起動する。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .invoke_handler(tauri::generate_handler![
            resolve_channel,
            fetch_recent_messages,
            fetch_emote_table,
            set_always_on_top,
            reset_window_state,
            open_twitch_channel,
            open_external_url
        ])
        .run(tauri::generate_context!())
        .expect("アプリの起動に失敗した");
}
