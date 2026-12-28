// Windowsでコンソールウィンドウを出さないための指定。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    twitch_comment_viewer_lib::run()
}
