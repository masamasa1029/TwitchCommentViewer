'use strict';

/*
 * styles.css の回帰テスト。
 * 画面切り替えはhidden属性で行うため、CSSのdisplay指定が
 * hidden属性に勝ってしまうと、隠した画面が表示され続ける。
 * （v0.1.0で実際に起きた不具合）
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('styles.css: hidden属性がdisplay指定より優先される', () => {
  const stylesText = fs.readFileSync(
    path.join(__dirname, '..', 'frontend', 'styles.css'),
    'utf8',
  );
  assert.match(stylesText, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
});

test('styles.css: コメント一覧のスクロールバーが細くて暗い', () => {
  const stylesText = fs.readFileSync(
    path.join(__dirname, '..', 'frontend', 'styles.css'),
    'utf8',
  );
  assert.match(stylesText, /scrollbar-width:\s*thin;/);
  assert.match(
    stylesText,
    /#comment-list::-webkit-scrollbar\s*\{\s*width:\s*8px;/,
  );
  assert.match(
    stylesText,
    /#comment-list::-webkit-scrollbar-thumb\s*\{\s*background:\s*#3f3f3f;/,
  );
});

test('styles.css: リンク色の初期値はグレーでCSS変数を使う', () => {
  const stylesText = fs.readFileSync(
    path.join(__dirname, '..', 'frontend', 'styles.css'),
    'utf8',
  );
  assert.match(stylesText, /--comment-link-color:\s*#aaaaaa;/);
  assert.match(
    stylesText,
    /\.comment-body a\.comment-link\s*\{\s*color:\s*var\(--comment-link-color\);/,
  );
});

test('styles.css: 削除されたコメントの取り消し線表示がある', () => {
  const stylesText = fs.readFileSync(
    path.join(__dirname, '..', 'frontend', 'styles.css'),
    'utf8',
  );
  assert.match(
    stylesText,
    /body\.deleted-comment-strikethrough \.comment\.is-deleted \.comment-body \{\s*text-decoration:\s*line-through;/s,
  );
});

test('スマホ向け: viewport指定と指操作向けの拡大表示がある', () => {
  const indexText = fs.readFileSync(
    path.join(__dirname, '..', 'frontend', 'index.html'),
    'utf8',
  );
  assert.match(
    indexText,
    /<meta name="viewport" content="width=device-width, initial-scale=1">/,
  );
  const stylesText = fs.readFileSync(
    path.join(__dirname, '..', 'frontend', 'styles.css'),
    'utf8',
  );
  assert.match(
    stylesText,
    /@media \(max-width: 640px\) and \(pointer: coarse\)/,
  );
});
