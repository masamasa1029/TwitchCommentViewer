'use strict';

/*
 * renderer.js（画面側の処理）
 *
 * 用語ガイド:
 *   IRC        : Twitchのチャットが使っている通信方式。匿名のまま
 *                WebSocketで接続し、チャンネルへJOINすると新着が届く。
 *   読み上げ   : ブラウザ標準の音声合成（speechSynthesis）で
 *                コメントを声に出す機能。
 *
 * 画面は「チャンネル入力画面」と「コメント表示画面」の2枚を切り替える。
 * 設定と最近見たチャンネルは localStorage に保存する。
 */

const {
  parseChannelLogin,
  hexColorToRgba,
  splitTextWithUrls,
  ircLineToEvent,
  buildCommentParts,
  buildSpeechText,
  createSpamFilter,
  formatElapsedTime,
  buildModerationMessage,
  isBotSender,
  isHiddenNameSender,
  defaultNameColor,
  calculateSmoothScrollTop,
} = window.TwitchViewerLogic;

const MAX_COMMENT_ROWS = 500;
const SETTINGS_STORAGE_KEY = 'twitch-comment-viewer-settings';
const RECENT_CHANNELS_STORAGE_KEY = 'twitch-comment-viewer-recent-channels';

const defaultSettings = {
  hideSenderName: true,
  hideEmote: false,
  spamFilterEnabled: false,
  alwaysOnTop: false,
  hideWindowFrame: false, // ウィンドウの枠と影を消す（exe版のみ）
  textColor: null, // nullなら初期色（白）
  backgroundColor: null, // nullなら初期色（黒）
  linkColor: null, // nullなら初期色（グレー）
  backgroundOpacity: 100, // 背景の不透明度（0〜100。exe版のウィンドウ透過用）
  textOpacity: 100, // 文字の不透明度（0〜100）
  fontWeight: 'normal',
  fontSize: 18,
  commentGap: 12, // コメント同士の間隔（px）
  showModerationMessages: false, // BAN・タイムアウトの通知行
  hideBotComments: true, // Botのコメントを出さない
  extraBotNames: '', // 非表示にする名前（カンマ区切り、常時適用）
  showViewerCount: false, // ヘッダーの視聴者数
  showFollowerCount: false, // ヘッダーのフォロワー数
  smoothScroll: false, // 新着への自動スクロールを滑らかにする
  deletedCommentMode: 'strikethrough', // 削除されたコメント: 'hide'/'show'/'strikethrough'
  speechEnabled: false,
  speechMode: 'latest', // 'latest'（新着優先）か 'all'（全て）
  speechReadName: false,
  speechShortenLongText: false,
  speechVolume: 100, // 0〜100
  speechPitch: 100, // 50〜200（100が標準）
};

let settings = loadSettings();
let currentChannel = null;
let chatSocket = null;
let reconnectTimerId = null;
let reconnectDelayMilliseconds = 1000;
let elapsedTimerId = null;
let channelRefreshTimerId = null;
let shouldStickToBottom = true;
let smoothScrollAnimationFrameId = null;
let smoothScrollLastTimestamp = null;
const spamFilter = createSpamFilter();
// 7TV / BetterTTV / FrankerFaceZ のエモート表（名前→画像URL）。
// チャンネル接続時に取得し直す。
let thirdPartyEmotes = new Map();
const displayedMessageIds = new Set();
let speechQueueCount = 0;

const homeScreenElement = document.getElementById('home-screen');
// ホーム画面では透明度を反映しない（入力画面が見えなくなるため）。
let isHomeScreen = true;
const commentScreenElement = document.getElementById('comment-screen');
const channelFormElement = document.getElementById('channel-form');
const channelInputElement = document.getElementById('channel-input');
const connectButtonElement = document.getElementById('connect-button');
const homeErrorElement = document.getElementById('home-error');
const recentChannelsElement = document.getElementById('recent-channels');
const recentChannelListElement = document.getElementById('recent-channel-list');
const commentListElement = document.getElementById('comment-list');
const scrollToLatestButtonElement = document.getElementById(
  'scroll-to-latest-button',
);

/**
 * 保存済み設定を読み込む。無ければ既定値。
 *
 * @returns {object} 設定
 */
function loadSettings() {
  try {
    const savedSettings = JSON.parse(
      localStorage.getItem(SETTINGS_STORAGE_KEY),
    );
    if (savedSettings && typeof savedSettings === 'object') {
      return { ...defaultSettings, ...savedSettings };
    }
  } catch {
    // 読めなければ既定値でよい。
  }
  return { ...defaultSettings };
}

/**
 * 設定を保存する。
 */
function saveSettings() {
  localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
}

/**
 * 設定を画面へ反映する（CSS変数とbodyのクラス）。
 */
function applySettingsToScreen() {
  const rootStyle = document.documentElement.style;
  // ホーム画面では背景・文字とも不透明にする。
  const effectiveTextOpacity = isHomeScreen ? 100 : settings.textOpacity;
  const effectiveBackgroundOpacity = isHomeScreen
    ? 100
    : settings.backgroundOpacity;
  rootStyle.setProperty(
    '--comment-text-color',
    hexColorToRgba(settings.textColor || '#ffffff', effectiveTextOpacity),
  );
  rootStyle.setProperty(
    '--comment-background-color',
    hexColorToRgba(
      settings.backgroundColor || '#000000',
      effectiveBackgroundOpacity,
    ),
  );
  rootStyle.setProperty(
    '--comment-text-opacity',
    String(Math.min(100, Math.max(0, effectiveTextOpacity)) / 100),
  );
  rootStyle.setProperty(
    '--comment-link-color',
    settings.linkColor || '#aaaaaa',
  );
  rootStyle.setProperty('--comment-font-size', `${settings.fontSize}px`);
  rootStyle.setProperty('--comment-font-weight', settings.fontWeight);
  rootStyle.setProperty('--comment-gap', `${settings.commentGap}px`);
  document.getElementById('viewer-count').hidden = !settings.showViewerCount;
  document.getElementById('follower-count').hidden =
    !settings.showFollowerCount;
  document.body.classList.toggle('hide-sender-name', settings.hideSenderName);
  document.body.classList.toggle('hide-emote', settings.hideEmote);
  document.body.classList.toggle(
    'deleted-comment-strikethrough',
    settings.deletedCommentMode === 'strikethrough',
  );
  if (settings.deletedCommentMode === 'hide') {
    // 表示・取り消し線で残していた削除済みコメントも、非表示へ切り替えたら消す。
    for (const deletedElement of commentListElement.querySelectorAll(
      '.comment.is-deleted',
    )) {
      deletedElement.remove();
    }
  }

  const speechToggleButton = document.getElementById('speech-toggle-button');
  speechToggleButton.classList.toggle('is-active', settings.speechEnabled);
  speechToggleButton.setAttribute(
    'aria-pressed',
    String(settings.speechEnabled),
  );
  if (!settings.smoothScroll && smoothScrollAnimationFrameId !== null) {
    // 滑らかスクロールを切ったら、途中の動きを止めて最下部へ合わせる。
    cancelSmoothScroll();
    if (shouldStickToBottom) {
      commentListElement.scrollTop = commentListElement.scrollHeight;
    }
  }
  window.twitchViewer.setAlwaysOnTop(settings.alwaysOnTop);
  document.body.classList.toggle('is-frameless', settings.hideWindowFrame);
  window.twitchViewer.setWindowFrame(!settings.hideWindowFrame);
}

/**
 * 設定パネルの各部品へ、現在の設定値を入れる。
 */
function fillSettingsPanel() {
  document.getElementById('setting-hide-name').checked =
    settings.hideSenderName;
  document.getElementById('setting-hide-emote').checked = settings.hideEmote;
  document.getElementById('setting-spam-filter').checked =
    settings.spamFilterEnabled;
  document.getElementById('setting-always-on-top').checked =
    settings.alwaysOnTop;
  document.getElementById('setting-hide-window-frame').checked =
    settings.hideWindowFrame;
  document.getElementById('setting-show-moderation').checked =
    settings.showModerationMessages;
  document.getElementById('setting-hide-bot').checked =
    settings.hideBotComments;
  document.getElementById('setting-extra-bot-names').value =
    settings.extraBotNames;
  document.getElementById('setting-show-viewer-count').checked =
    settings.showViewerCount;
  document.getElementById('setting-show-follower-count').checked =
    settings.showFollowerCount;
  document.getElementById('setting-smooth-scroll').checked =
    settings.smoothScroll;
  document.getElementById('setting-deleted-comment-mode').value =
    settings.deletedCommentMode;
  document.getElementById('setting-text-color').value =
    settings.textColor || '#ffffff';
  document.getElementById('setting-background-color').value =
    settings.backgroundColor || '#000000';
  document.getElementById('setting-link-color').value =
    settings.linkColor || '#aaaaaa';
  document.getElementById('setting-font-weight').value = settings.fontWeight;
  document.getElementById('setting-font-size').value = settings.fontSize;
  document.getElementById('setting-font-size-value').textContent =
    `${settings.fontSize}px`;
  document.getElementById('setting-comment-gap').value = settings.commentGap;
  document.getElementById('setting-comment-gap-value').textContent =
    `${settings.commentGap}px`;
  document.getElementById('setting-background-opacity').value =
    settings.backgroundOpacity;
  document.getElementById('setting-background-opacity-value').textContent =
    `${settings.backgroundOpacity}%`;
  document.getElementById('setting-text-opacity').value =
    settings.textOpacity;
  document.getElementById('setting-text-opacity-value').textContent =
    `${settings.textOpacity}%`;
  document.getElementById('setting-speech-mode-latest').checked =
    settings.speechMode === 'latest';
  document.getElementById('setting-speech-mode-all').checked =
    settings.speechMode === 'all';
  document.getElementById('setting-speech-read-name').checked =
    settings.speechReadName;
  document.getElementById('setting-speech-shorten').checked =
    settings.speechShortenLongText;
  document.getElementById('setting-speech-volume').value =
    settings.speechVolume;
  document.getElementById('setting-speech-pitch').value = settings.speechPitch;
}

/**
 * 設定パネルの変更を受け付ける配線をする。
 * 変更は即時反映して保存する（保存ボタンは無い）。
 */
function wireSettingsPanel() {
  const bindCheckbox = (elementId, settingKey) => {
    document.getElementById(elementId).addEventListener('change', (event) => {
      settings[settingKey] = event.target.checked;
      saveSettings();
      applySettingsToScreen();
    });
  };
  bindCheckbox('setting-hide-name', 'hideSenderName');
  bindCheckbox('setting-hide-emote', 'hideEmote');
  bindCheckbox('setting-spam-filter', 'spamFilterEnabled');
  bindCheckbox('setting-always-on-top', 'alwaysOnTop');
  bindCheckbox('setting-hide-window-frame', 'hideWindowFrame');
  bindCheckbox('setting-show-moderation', 'showModerationMessages');
  bindCheckbox('setting-hide-bot', 'hideBotComments');
  bindCheckbox('setting-show-viewer-count', 'showViewerCount');
  bindCheckbox('setting-show-follower-count', 'showFollowerCount');
  bindCheckbox('setting-smooth-scroll', 'smoothScroll');
  document
    .getElementById('setting-deleted-comment-mode')
    .addEventListener('change', (event) => {
      settings.deletedCommentMode = event.target.value;
      saveSettings();
      applySettingsToScreen();
    });
  document
    .getElementById('setting-extra-bot-names')
    .addEventListener('input', (event) => {
      settings.extraBotNames = event.target.value;
      saveSettings();
    });
  bindCheckbox('setting-speech-read-name', 'speechReadName');
  bindCheckbox('setting-speech-shorten', 'speechShortenLongText');

  const bindColor = (elementId, resetButtonId, settingKey) => {
    document.getElementById(elementId).addEventListener('input', (event) => {
      settings[settingKey] = event.target.value;
      saveSettings();
      applySettingsToScreen();
    });
    document.getElementById(resetButtonId).addEventListener('click', () => {
      settings[settingKey] = null;
      saveSettings();
      fillSettingsPanel();
      applySettingsToScreen();
    });
  };
  bindColor('setting-text-color', 'setting-text-color-reset', 'textColor');
  bindColor(
    'setting-background-color',
    'setting-background-color-reset',
    'backgroundColor',
  );
  bindColor('setting-link-color', 'setting-link-color-reset', 'linkColor');

  document
    .getElementById('setting-font-weight')
    .addEventListener('change', (event) => {
      settings.fontWeight = event.target.value;
      saveSettings();
      applySettingsToScreen();
    });

  document
    .getElementById('setting-font-size')
    .addEventListener('input', (event) => {
      settings.fontSize = Number(event.target.value);
      document.getElementById('setting-font-size-value').textContent =
        `${settings.fontSize}px`;
      saveSettings();
      applySettingsToScreen();
    });

  document
    .getElementById('setting-comment-gap')
    .addEventListener('input', (event) => {
      settings.commentGap = Number(event.target.value);
      document.getElementById('setting-comment-gap-value').textContent =
        `${settings.commentGap}px`;
      saveSettings();
      applySettingsToScreen();
    });

  const bindOpacitySlider = (elementId, valueElementId, settingKey) => {
    document.getElementById(elementId).addEventListener('input', (event) => {
      settings[settingKey] = Number(event.target.value);
      document.getElementById(valueElementId).textContent =
        `${settings[settingKey]}%`;
      saveSettings();
      applySettingsToScreen();
    });
  };
  bindOpacitySlider(
    'setting-background-opacity',
    'setting-background-opacity-value',
    'backgroundOpacity',
  );
  bindOpacitySlider(
    'setting-text-opacity',
    'setting-text-opacity-value',
    'textOpacity',
  );

  for (const radioElement of document.querySelectorAll(
    'input[name="speech-mode"]',
  )) {
    radioElement.addEventListener('change', (event) => {
      settings.speechMode = event.target.value;
      saveSettings();
    });
  }

  document
    .getElementById('setting-reset')
    .addEventListener('click', () => {
      settings = { ...defaultSettings };
      saveSettings();
      fillSettingsPanel();
      applySettingsToScreen();
      // ウィンドウの大きさと位置も初期状態へ戻す。
      if (window.twitchViewer.resetWindowState) {
        window.twitchViewer.resetWindowState();
      }
    });

  document
    .getElementById('setting-speech-volume')
    .addEventListener('input', (event) => {
      settings.speechVolume = Number(event.target.value);
      saveSettings();
    });
  document
    .getElementById('setting-speech-pitch')
    .addEventListener('input', (event) => {
      settings.speechPitch = Number(event.target.value);
      saveSettings();
    });
}

/**
 * 最近見たチャンネルの一覧を読み込む。
 *
 * @returns {string[]} loginの並び（新しい順）
 */
function loadRecentChannels() {
  try {
    const recentChannels = JSON.parse(
      localStorage.getItem(RECENT_CHANNELS_STORAGE_KEY),
    );
    if (Array.isArray(recentChannels)) {
      return recentChannels.filter(
        (login) => typeof login === 'string' && login !== '',
      );
    }
  } catch {
    // 読めなければ空でよい。
  }
  return [];
}

/**
 * 見たチャンネルを最近見た一覧の先頭へ入れる（最大8件）。
 *
 * @param {string} login チャンネルlogin
 */
function rememberRecentChannel(login) {
  const recentChannels = loadRecentChannels().filter(
    (recentLogin) => recentLogin !== login,
  );
  recentChannels.unshift(login);
  localStorage.setItem(
    RECENT_CHANNELS_STORAGE_KEY,
    JSON.stringify(recentChannels.slice(0, 8)),
  );
}

/**
 * 入力画面の「最近見たチャンネル」ボタンを描く。
 */
function renderRecentChannels() {
  const recentChannels = loadRecentChannels();
  recentChannelListElement.textContent = '';
  recentChannelsElement.hidden = recentChannels.length === 0;
  for (const login of recentChannels) {
    const channelButton = document.createElement('button');
    channelButton.type = 'button';
    channelButton.className = 'recent-channel-button';
    channelButton.textContent = login;
    channelButton.addEventListener('click', () => {
      channelInputElement.value = login;
      connectToChannel(login);
    });
    recentChannelListElement.appendChild(channelButton);
  }
}

/**
 * 入力画面にエラーを出す。
 *
 * @param {string} message エラー文
 */
function showHomeError(message) {
  homeErrorElement.textContent = message;
  homeErrorElement.hidden = message === '';
}

/**
 * 接続状態の表示を更新する。
 *
 * @param {string} statusText 状態の文言（空なら消す）
 * @param {boolean} isError エラー表示にするか
 */
function setConnectionStatus(statusText, isError = false) {
  const statusElement = document.getElementById('connection-status');
  statusElement.textContent = statusText;
  statusElement.classList.toggle('is-error', isError);
}

/**
 * ヘッダー（チャンネル名・LIVE・視聴者数など）を描く。
 *
 * @param {object} channel チャンネル情報
 */
function renderChannelHeader(channel) {
  document.title = `${channel.login}｜Twitch Comment Viewer`;
  const channelIconElement = document.getElementById('channel-icon');
  if (channel.profilePicUrl) {
    channelIconElement.src = channel.profilePicUrl;
    channelIconElement.hidden = false;
  } else {
    channelIconElement.hidden = true;
  }
  const channelNameElement = document.getElementById('channel-name');
  channelNameElement.textContent = channel.displayName;
  channelNameElement.title = `${channel.login} をTwitchで開く`;
  document.getElementById('live-badge').hidden = !channel.livestream;
  document.getElementById('viewer-count').textContent = channel.livestream
    ? `👤 ${channel.livestream.viewerCount.toLocaleString('ja-JP')} 視聴者`
    : 'オフライン';
  document.getElementById('follower-count').textContent =
    `${channel.followersCount.toLocaleString('ja-JP')} フォロワー`;

  // 配信経過時間は1秒ごとに進める。
  if (elapsedTimerId !== null) {
    clearInterval(elapsedTimerId);
    elapsedTimerId = null;
  }
  const elapsedElement = document.getElementById('elapsed-time');
  const startedAtMilliseconds =
    channel.livestream && channel.livestream.startedAt
      ? Date.parse(channel.livestream.startedAt)
      : NaN;
  elapsedElement.hidden = !Number.isFinite(startedAtMilliseconds);
  if (Number.isFinite(startedAtMilliseconds)) {
    const updateElapsedTime = () => {
      elapsedElement.textContent = formatElapsedTime(
        (Date.now() - startedAtMilliseconds) / 1000,
      );
    };
    updateElapsedTime();
    elapsedTimerId = setInterval(updateElapsedTime, 1000);
  } else {
    elapsedElement.textContent = '';
  }
}

/**
 * コメント1件分の要素を作る。
 *
 * @param {{id: string, content: string, emotesTag: string, isAction: boolean,
 *   sender: {username: string, login: string, color: string|null}}} message
 * @returns {HTMLElement} コメント行の要素
 */
function createCommentElement(message) {
  const commentElement = document.createElement('div');
  commentElement.className = message.isAction ? 'comment is-action' : 'comment';
  if (message.id) {
    commentElement.dataset.messageId = message.id;
  }
  if (message.sender.login) {
    commentElement.dataset.senderLogin = message.sender.login;
  }

  const senderElement = document.createElement('span');
  senderElement.className = 'comment-sender';
  senderElement.textContent = message.sender.username;
  senderElement.style.color =
    message.sender.color || defaultNameColor(message.sender.login);
  commentElement.appendChild(senderElement);

  const bodyElement = document.createElement('span');
  bodyElement.className = 'comment-body';
  const commentParts = buildCommentParts(
    message.content,
    message.emotesTag,
    thirdPartyEmotes,
  );
  for (const part of commentParts) {
    if (part.kind === 'text') {
      for (const textPart of splitTextWithUrls(part.text)) {
        if (textPart.kind === 'url') {
          const linkElement = document.createElement('a');
          linkElement.className = 'comment-link';
          linkElement.href = textPart.text;
          linkElement.textContent = textPart.text;
          linkElement.title = '既定のブラウザで開く';
          linkElement.addEventListener('click', (event) => {
            event.preventDefault();
            window.twitchViewer.openExternalUrl(textPart.text);
          });
          bodyElement.appendChild(linkElement);
        } else {
          bodyElement.appendChild(document.createTextNode(textPart.text));
        }
      }
    } else {
      const emoteImageElement = document.createElement('img');
      emoteImageElement.className = 'emote';
      emoteImageElement.src = part.url;
      emoteImageElement.alt = part.name;
      emoteImageElement.title = part.name;
      emoteImageElement.loading = 'lazy';
      // 画像が取れなければ、元の文字のまま出す。
      emoteImageElement.addEventListener('error', () => {
        emoteImageElement.replaceWith(document.createTextNode(part.name));
      });
      bodyElement.appendChild(emoteImageElement);
    }
  }
  commentElement.appendChild(bodyElement);
  return commentElement;
}

/**
 * 進行中の滑らかスクロールを止める。
 */
function cancelSmoothScroll() {
  if (smoothScrollAnimationFrameId !== null) {
    cancelAnimationFrame(smoothScrollAnimationFrameId);
    smoothScrollAnimationFrameId = null;
  }
  smoothScrollLastTimestamp = null;
}

/**
 * 滑らかスクロールを1コマ進める。
 * 目標位置は毎コマ計算し直すため、途中で新着が増えても追いかけ続けられる。
 *
 * @param {number} timestamp requestAnimationFrameが渡す時刻（ミリ秒）
 */
function advanceSmoothScroll(timestamp) {
  const elapsedMilliseconds =
    smoothScrollLastTimestamp === null
      ? 16
      : timestamp - smoothScrollLastTimestamp;
  smoothScrollLastTimestamp = timestamp;

  const targetScrollTop =
    commentListElement.scrollHeight - commentListElement.clientHeight;
  const nextScrollTop = calculateSmoothScrollTop(
    commentListElement.scrollTop,
    targetScrollTop,
    elapsedMilliseconds,
  );
  commentListElement.scrollTop = nextScrollTop;

  if (Math.abs(targetScrollTop - nextScrollTop) <= 0.5) {
    cancelSmoothScroll();
    return;
  }
  smoothScrollAnimationFrameId = requestAnimationFrame(advanceSmoothScroll);
}

/**
 * コメント一覧を最下部へスクロールする。
 * 滑らかスクロールが有効なら少しずつ寄せ、無効なら一気に合わせる。
 *
 * @param {{instant: boolean}} options instantがtrueなら設定によらず一気に合わせる
 *   （接続直後の過去コメント表示など、途中経過を見せる必要がない場面用）
 */
function scrollCommentListToBottom(options = { instant: false }) {
  scrollToLatestButtonElement.hidden = true;
  if (!settings.smoothScroll || options.instant) {
    cancelSmoothScroll();
    commentListElement.scrollTop = commentListElement.scrollHeight;
    return;
  }

  const targetScrollTop =
    commentListElement.scrollHeight - commentListElement.clientHeight;
  const distanceFromBottom = targetScrollTop - commentListElement.scrollTop;
  if (distanceFromBottom <= 0.5) {
    cancelSmoothScroll();
    commentListElement.scrollTop = targetScrollTop;
    return;
  }
  if (distanceFromBottom > commentListElement.clientHeight) {
    // 1画面より遠いときは、途中を全部流さず1画面手前まで飛んでから寄せる。
    commentListElement.scrollTop =
      targetScrollTop - commentListElement.clientHeight;
  }
  if (smoothScrollAnimationFrameId === null) {
    smoothScrollLastTimestamp = null;
    smoothScrollAnimationFrameId = requestAnimationFrame(advanceSmoothScroll);
  }
}

/**
 * コメントを1件表示する。重複と連投規制に当たるものは出さない。
 *
 * @param {object} message コメント
 * @param {{isBackfill: boolean}} options 過去分の取り込みかどうか
 */
function appendComment(message, options = { isBackfill: false }) {
  if (message.id) {
    if (displayedMessageIds.has(message.id)) {
      return;
    }
    displayedMessageIds.add(message.id);
  }

  // 「非表示にする名前」はBot非表示設定とは独立に常時適用する。
  if (isHiddenNameSender(message.sender, settings.extraBotNames)) {
    return;
  }
  if (settings.hideBotComments && isBotSender(message.sender)) {
    return;
  }

  if (
    settings.spamFilterEnabled &&
    !options.isBackfill &&
    spamFilter.shouldSuppress(
      message.sender.login || message.sender.username,
      message.content,
      Date.now(),
    )
  ) {
    return;
  }

  commentListElement.appendChild(createCommentElement(message));

  // 行数が増えすぎたら古い方から外す。
  while (commentListElement.childElementCount > MAX_COMMENT_ROWS) {
    commentListElement.firstElementChild.remove();
  }

  if (shouldStickToBottom) {
    // 過去コメントの取り込みでは、途中経過を見せず最下部へ合わせる。
    scrollCommentListToBottom({ instant: options.isBackfill });
  } else {
    scrollToLatestButtonElement.hidden = false;
  }

  if (!options.isBackfill) {
    speakComment(message);
  }
}

/**
 * システム行（接続状態のお知らせなど）を表示する。
 *
 * @param {string} text 文言
 */
function appendSystemRow(text) {
  const systemRowElement = document.createElement('div');
  systemRowElement.className = 'comment-system';
  systemRowElement.textContent = text;
  commentListElement.appendChild(systemRowElement);
  if (shouldStickToBottom) {
    scrollCommentListToBottom();
  }
}

/**
 * コメントを読み上げる。
 * 新着優先モードでは、読み上げ中でも新しいコメントへ乗り換える。
 * 全てモードでは順番に読み上げる（溜まりすぎたら古い待ちを捨てる）。
 *
 * @param {object} message コメント
 */
function speakComment(message) {
  if (!settings.speechEnabled) {
    return;
  }
  const commentParts = buildCommentParts(
    message.content,
    message.emotesTag,
    thirdPartyEmotes,
  );
  const speechText = buildSpeechText(commentParts, {
    senderName: message.sender.username,
    readSenderName: settings.speechReadName,
    shortenLongText: settings.speechShortenLongText,
  });
  if (speechText === '') {
    return;
  }

  const utterance = new SpeechSynthesisUtterance(speechText);
  utterance.lang = 'ja-JP';
  utterance.volume = settings.speechVolume / 100;
  utterance.pitch = settings.speechPitch / 100;
  const japaneseVoice = speechSynthesis
    .getVoices()
    .find((voice) => voice.lang && voice.lang.startsWith('ja'));
  if (japaneseVoice) {
    utterance.voice = japaneseVoice;
  }

  if (settings.speechMode === 'latest') {
    speechSynthesis.cancel();
    speechQueueCount = 0;
  } else if (speechQueueCount >= 20) {
    // 全てモードでも、待ちが溜まりすぎたら新しい分は諦めて追いつく。
    return;
  }
  speechQueueCount += 1;
  const finishUtterance = () => {
    speechQueueCount = Math.max(0, speechQueueCount - 1);
  };
  utterance.onend = finishUtterance;
  utterance.onerror = finishUtterance;
  speechSynthesis.speak(utterance);
}

/**
 * 削除されたコメントへ、設定どおりの扱いを適用する。
 * 非表示なら要素を消し、表示・取り消し線なら印だけ付ける
 * （見た目はbodyのクラスで切り替わるため、設定変更にも追随できる）。
 *
 * @param {HTMLElement} commentElement 対象のコメント要素
 */
function applyDeletedCommentMode(commentElement) {
  if (settings.deletedCommentMode === 'hide') {
    commentElement.remove();
  } else {
    commentElement.classList.add('is-deleted');
  }
}

/**
 * IRCから届いた1行を処理する。
 *
 * @param {string} line IRCの行
 */
function handleIrcLine(line) {
  const event = ircLineToEvent(line);
  if (!event) {
    return;
  }

  if (event.kind === 'ping') {
    if (chatSocket && chatSocket.readyState === WebSocket.OPEN) {
      chatSocket.send('PONG :tmi.twitch.tv');
    }
    return;
  }

  if (event.kind === 'comment') {
    appendComment(event.message);
    return;
  }

  if (event.kind === 'deleted' && event.messageId) {
    const deletedElement = commentListElement.querySelector(
      `[data-message-id="${CSS.escape(event.messageId)}"]`,
    );
    if (deletedElement) {
      applyDeletedCommentMode(deletedElement);
    }
    return;
  }

  if (event.kind === 'clearchat') {
    if (!event.targetLogin) {
      // 対象なしはチャット全体のクリア。
      commentListElement.textContent = '';
      displayedMessageIds.clear();
      appendSystemRow('チャットがクリアされました');
      return;
    }
    // BAN・タイムアウトされた人の表示済みコメントにも、
    // 削除されたコメントと同じ扱いを適用する（Twitch本体と同じ動き）。
    for (const commentElement of commentListElement.querySelectorAll(
      `.comment[data-sender-login="${CSS.escape(event.targetLogin)}"]`,
    )) {
      applyDeletedCommentMode(commentElement);
    }
    const moderationMessage = buildModerationMessage(event);
    if (moderationMessage && settings.showModerationMessages) {
      appendSystemRow(moderationMessage);
    }
  }
}

/**
 * コメントのWebSocketを閉じて、再接続の予約も止める。
 */
function disconnectChatSocket() {
  if (reconnectTimerId !== null) {
    clearTimeout(reconnectTimerId);
    reconnectTimerId = null;
  }
  if (chatSocket) {
    chatSocket.onclose = null;
    chatSocket.close();
    chatSocket = null;
  }
}

/**
 * TwitchのIRCへ匿名でつなぐ。切れたら間隔を空けて再接続する。
 * ログインは不要で、コメントの読み取りだけができる。
 *
 * @param {object} channel チャンネル情報
 */
function connectChatSocket(channel) {
  disconnectChatSocket();
  setConnectionStatus('接続中…');

  chatSocket = new WebSocket('wss://irc-ws.chat.twitch.tv:443');

  chatSocket.onopen = () => {
    reconnectDelayMilliseconds = 1000;
    const anonymousNick = `justinfan${Math.floor(10000 + Math.random() * 90000)}`;
    chatSocket.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
    chatSocket.send('PASS SCHMOOPIIE');
    chatSocket.send(`NICK ${anonymousNick}`);
    chatSocket.send(`JOIN #${channel.login}`);
    setConnectionStatus('');
  };

  chatSocket.onmessage = (messageEvent) => {
    // 1フレームに複数行入ることがある。
    for (const line of String(messageEvent.data).split('\r\n')) {
      if (line !== '') {
        handleIrcLine(line);
      }
    }
  };

  chatSocket.onclose = () => {
    if (!currentChannel || currentChannel.login !== channel.login) {
      return;
    }
    setConnectionStatus('再接続中…', true);
    reconnectTimerId = setTimeout(() => {
      connectChatSocket(channel);
    }, reconnectDelayMilliseconds);
    reconnectDelayMilliseconds = Math.min(
      reconnectDelayMilliseconds * 2,
      30000,
    );
  };

  chatSocket.onerror = () => {
    if (chatSocket) {
      chatSocket.close();
    }
  };
}

/**
 * チャンネル情報を1分ごとに取り直してヘッダーを更新する。
 * 配信が終わればLIVE表示と経過時間が消え、始まればまた出る。
 * 視聴者数・フォロワー数も合わせて最新になる。
 * Twitchへのリクエストは1分に1回だけ。
 */
function startChannelRefresh() {
  stopChannelRefresh();
  channelRefreshTimerId = setInterval(async () => {
    if (!currentChannel) {
      return;
    }
    const loginAtStart = currentChannel.login;
    try {
      const refreshedChannel =
        await window.twitchViewer.resolveChannel(loginAtStart);
      // 取得中に別のチャンネルへ移っていたら捨てる。
      if (!currentChannel || currentChannel.login !== loginAtStart) {
        return;
      }
      currentChannel = refreshedChannel;
      renderChannelHeader(refreshedChannel);
    } catch {
      // 取れなかった回はそのまま次回に任せる。
    }
  }, 60000);
}

/**
 * チャンネル情報の定期更新を止める。
 */
function stopChannelRefresh() {
  if (channelRefreshTimerId !== null) {
    clearInterval(channelRefreshTimerId);
    channelRefreshTimerId = null;
  }
}

/**
 * Web版で、アドレス欄のチャンネル指定（?channel=login）を更新する。
 * ブックマークやリンク共有で、同じチャンネルをそのまま開けるようにする。
 *
 * @param {string|null} login チャンネルlogin。nullなら指定を消す
 */
function updateWebUrlChannel(login) {
  if (!window.twitchViewer.isWebVersion) {
    return;
  }
  const url = new URL(window.location.href);
  if (login) {
    url.searchParams.set('channel', login);
  } else {
    url.searchParams.delete('channel');
  }
  window.history.replaceState(null, '', url);
}

/**
 * チャンネルへ接続してコメント表示画面へ移る。
 *
 * @param {string} login チャンネルlogin
 */
async function connectToChannel(login) {
  showHomeError('');
  connectButtonElement.disabled = true;
  connectButtonElement.textContent = '接続中…';
  try {
    const channel = await window.twitchViewer.resolveChannel(login);
    currentChannel = channel;
    rememberRecentChannel(channel.login);
    updateWebUrlChannel(channel.login);

    isHomeScreen = false;
    homeScreenElement.hidden = true;
    commentScreenElement.hidden = false;
    applySettingsToScreen();
    commentListElement.textContent = '';
    displayedMessageIds.clear();
    spamFilter.reset();
    thirdPartyEmotes = new Map();
    shouldStickToBottom = true;
    renderChannelHeader(channel);
    startChannelRefresh();

    // 外部エモート表と過去コメントを並行して取得する。
    // どちらも取れなくても、新着コメントの表示は続ける。
    const [emoteTable, recentMessages] = await Promise.all([
      window.twitchViewer
        .fetchEmoteTable(channel.channelId)
        .catch(() => new Map()),
      window.twitchViewer
        .fetchRecentMessages(channel.login)
        .catch(() => []),
    ]);
    // 待っている間に別のチャンネルへ移っていたら、古い分は捨てる。
    if (!currentChannel || currentChannel.login !== channel.login) {
      return;
    }
    thirdPartyEmotes = emoteTable;
    // 過去分は古い順で返るので、そのまま先に表示する。
    for (const message of recentMessages) {
      appendComment(message, { isBackfill: true });
    }
    scrollCommentListToBottom({ instant: true });

    connectChatSocket(channel);
  } catch (error) {
    showHomeError(
      `接続できなかったよ。チャンネルIDを確認してね。（${error.message}）`,
    );
  } finally {
    connectButtonElement.disabled = false;
    connectButtonElement.textContent = '表示する';
  }
}

/**
 * 入力画面へ戻る。
 */
function goHome() {
  cancelSmoothScroll();
  disconnectChatSocket();
  stopChannelRefresh();
  speechSynthesis.cancel();
  currentChannel = null;
  updateWebUrlChannel(null);
  document.title = 'Twitch Comment Viewer';
  isHomeScreen = true;
  commentScreenElement.hidden = true;
  homeScreenElement.hidden = false;
  applySettingsToScreen();
  renderRecentChannels();
  channelInputElement.focus();
  channelInputElement.select();
}

// ---------- 画面の配線 ----------

channelFormElement.addEventListener('submit', (event) => {
  event.preventDefault();
  const login = parseChannelLogin(channelInputElement.value);
  if (!login) {
    showHomeError('TwitchのURLかチャンネルIDを入力してね。');
    return;
  }
  connectToChannel(login);
});

document.getElementById('home-button').addEventListener('click', goHome);

// 枠なしのときは、ヘッダーと入力画面の空き部分を掴んでウィンドウを動かす。
// ボタンや入力欄の上では動かさない。
for (const dragAreaElement of [
  document.getElementById('channel-header'),
  homeScreenElement,
]) {
  dragAreaElement.addEventListener('mousedown', (event) => {
    if (!settings.hideWindowFrame || event.button !== 0) {
      return;
    }
    if (event.target.closest('button, input, select, label, a')) {
      return;
    }
    window.twitchViewer.startWindowDrag();
  });
}

for (const closeButtonElement of document.querySelectorAll(
  '.frameless-close-button',
)) {
  closeButtonElement.addEventListener('click', () => {
    window.twitchViewer.closeWindow();
  });
}

document.getElementById('channel-name').addEventListener('click', () => {
  if (currentChannel) {
    window.twitchViewer.openTwitchChannel(currentChannel.login);
  }
});

document
  .getElementById('speech-toggle-button')
  .addEventListener('click', () => {
    settings.speechEnabled = !settings.speechEnabled;
    if (!settings.speechEnabled) {
      speechSynthesis.cancel();
    }
    saveSettings();
    applySettingsToScreen();
  });

document
  .getElementById('settings-toggle-button')
  .addEventListener('click', (event) => {
    const settingsPanelElement = document.getElementById('settings-panel');
    settingsPanelElement.hidden = !settingsPanelElement.hidden;
    event.currentTarget.classList.toggle(
      'is-active',
      !settingsPanelElement.hidden,
    );
    event.currentTarget.setAttribute(
      'aria-pressed',
      String(!settingsPanelElement.hidden),
    );
  });

// 上へスクロールしたら自動追随を止め、最下部へ戻ったら再開する。
// 滑らかスクロール中はまだ最下部に着いていないため、
// その途中の位置で自動追随を止めてしまわないよう判定しない。
commentListElement.addEventListener('scroll', () => {
  if (smoothScrollAnimationFrameId !== null) {
    return;
  }
  const distanceFromBottom =
    commentListElement.scrollHeight -
    commentListElement.scrollTop -
    commentListElement.clientHeight;
  shouldStickToBottom = distanceFromBottom < 60;
  if (shouldStickToBottom) {
    scrollToLatestButtonElement.hidden = true;
  }
});

// 本人がホイール・タッチ・スクロールバーで動かし始めたら、
// 滑らかスクロールは譲って止める（その後の位置で自動追随を判定する）。
function stopSmoothScrollForManualScroll() {
  if (smoothScrollAnimationFrameId === null) {
    return;
  }
  cancelSmoothScroll();
  const distanceFromBottom =
    commentListElement.scrollHeight -
    commentListElement.scrollTop -
    commentListElement.clientHeight;
  shouldStickToBottom = distanceFromBottom < 60;
  scrollToLatestButtonElement.hidden = shouldStickToBottom;
}
// スクロールバーは、本人がスクロールしたときと、右端にマウスを
// 寄せたときだけ少しの間表示する。新着コメントの自動追随でも
// scrollイベントは起きるため、表示のきっかけは本人の操作に限る。
let scrollbarHideTimerId = null;
function showScrollbarBriefly() {
  commentListElement.classList.add('is-scrolling');
  if (scrollbarHideTimerId !== null) {
    clearTimeout(scrollbarHideTimerId);
  }
  scrollbarHideTimerId = setTimeout(() => {
    commentListElement.classList.remove('is-scrolling');
    scrollbarHideTimerId = null;
  }, 900);
}

commentListElement.addEventListener(
  'wheel',
  () => {
    stopSmoothScrollForManualScroll();
    showScrollbarBriefly();
  },
  { passive: true },
);
commentListElement.addEventListener(
  'touchmove',
  () => {
    stopSmoothScrollForManualScroll();
    showScrollbarBriefly();
  },
  { passive: true },
);
// 右端にマウスを寄せたときも表示する（掴む場所が分かるように）。
commentListElement.addEventListener('mousemove', (event) => {
  const listRect = commentListElement.getBoundingClientRect();
  if (listRect.right - event.clientX <= 24) {
    showScrollbarBriefly();
  }
});
commentListElement.addEventListener('pointerdown', (event) => {
  // スクロールバーを掴んだときだけ止める。コメント中のリンクを
  // 押しただけで自動追随が止まらないようにするため。
  if (event.target === commentListElement) {
    stopSmoothScrollForManualScroll();
    showScrollbarBriefly();
  }
});

scrollToLatestButtonElement.addEventListener('click', () => {
  shouldStickToBottom = true;
  scrollCommentListToBottom();
});

// 起動時の初期化。
if (window.twitchViewer.isWebVersion) {
  // 最前面固定とウィンドウ透過はブラウザではできないため、設定項目自体を隠す。
  document.getElementById('setting-always-on-top-label').hidden = true;
  document.getElementById('setting-hide-window-frame-label').hidden = true;
  document.getElementById('setting-background-opacity-label').hidden = true;
  document.getElementById('setting-text-opacity-label').hidden = true;
}
fillSettingsPanel();
wireSettingsPanel();
applySettingsToScreen();
renderRecentChannels();
const recentChannelsAtStartup = loadRecentChannels();
if (recentChannelsAtStartup.length > 0) {
  channelInputElement.value = recentChannelsAtStartup[0];
}
channelInputElement.focus();

// Web版でアドレスに ?channel=login が付いていたら、そのまま接続する。
if (window.twitchViewer.isWebVersion) {
  const channelLoginFromUrl = parseChannelLogin(
    new URLSearchParams(window.location.search).get('channel') || '',
  );
  if (channelLoginFromUrl) {
    channelInputElement.value = channelLoginFromUrl;
    connectToChannel(channelLoginFromUrl);
  }
}
