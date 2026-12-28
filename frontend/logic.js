'use strict';

(function () {

/*
 * logic.js
 *
 * 用語ガイド:
 *   login      : TwitchのチャンネルID文字列。URLの twitch.tv/<login> の部分。
 *                表示名（displayName）とは別で、英数字とアンダースコアだけ。
 *   IRC        : Twitchのチャットが使っている通信方式。匿名のまま
 *                WebSocketで接続してコメントを受け取れる。
 *   タグ       : IRCの各行に付く付加情報（投稿者名・色・エモート位置など）。
 *   エモート   : Twitchのスタンプ画像。公式エモートはタグの位置情報で、
 *                7TV / BetterTTV / FrankerFaceZ のエモートは名前で判別する。
 *   連投規制   : 同じ人の同じ文の繰り返しや、短時間の大量投稿を
 *                表示から外す仕組み。
 *   滑らかスクロール : 新着コメントへ一覧を一気に飛ばさず、
 *                少しずつ最下部へ寄せていく表示方法。
 *
 * このファイルは画面（renderer）とテストの両方から使えるよう、
 * DOMに触らない純粋な関数だけを置く。
 */

/**
 * 入力文字列からTwitchのチャンネルloginを取り出す。
 * URL（https://www.twitch.tv/k4sen など）でも、loginそのものでも受け付ける。
 * ポップアウトチャットのURL（twitch.tv/popout/<login>/chat）にも対応する。
 *
 * @param {string} inputValue ユーザーの入力
 * @returns {string|null} login（小文字）。取り出せなければnull
 */
function parseChannelLogin(inputValue) {
  if (typeof inputValue !== 'string') {
    return null;
  }
  const trimmedValue = inputValue.trim();
  if (trimmedValue === '') {
    return null;
  }

  // URL形式なら、ホスト名の次のパス部分をloginとして読む。
  const urlMatch = trimmedValue.match(
    /^(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\/(?:popout\/)?([^/?#\s]+)/i,
  );
  const loginCandidate = (urlMatch ? urlMatch[1] : trimmedValue).toLowerCase();

  // loginに使えるのは英数字とアンダースコアだけ（3〜25文字）。
  if (!/^[a-z0-9_]{3,25}$/.test(loginCandidate)) {
    return null;
  }
  // チャンネル名ではない予約パスは弾く。
  const reservedPaths = new Set([
    'clips',
    'creator',
    'dashboard',
    'directory',
    'drops',
    'embed',
    'esports',
    'following',
    'friends',
    'gaming',
    'inventory',
    'irl',
    'login',
    'moderator',
    'music',
    'popout',
    'prime',
    'search',
    'settings',
    'signup',
    'subscriptions',
    'turbo',
    'video',
    'videos',
    'wallet',
  ]);
  if (reservedPaths.has(loginCandidate)) {
    return null;
  }
  return loginCandidate;
}

/**
 * #rrggbb形式の色に不透明度を付けて、CSSのrgba()文字列にする。
 * ウィンドウ透過（exe版）で背景や文字だけを透かすために使う。
 *
 * @param {string} hexColor #rrggbb形式の色
 * @param {number} opacityPercent 不透明度（0〜100。100で不透明）
 * @returns {string} rgba()文字列。色の形式が違う場合は元の文字列
 */
function hexColorToRgba(hexColor, opacityPercent) {
  const colorMatch =
    typeof hexColor === 'string'
      ? hexColor.match(/^#([0-9a-fA-F]{6})$/)
      : null;
  if (!colorMatch) {
    return hexColor;
  }
  const red = parseInt(colorMatch[1].slice(0, 2), 16);
  const green = parseInt(colorMatch[1].slice(2, 4), 16);
  const blue = parseInt(colorMatch[1].slice(4, 6), 16);
  const clampedPercent = Math.min(
    100,
    Math.max(0, Number.isFinite(opacityPercent) ? opacityPercent : 100),
  );
  const alpha = Math.round(clampedPercent) / 100;
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

/**
 * テキストを、通常テキストとURLの部品に分解する。
 * URL末尾の句読点や閉じ括弧は、文の一部とみなしてURLから外す。
 *
 * @param {string} text 対象テキスト
 * @returns {Array<{kind: string, text: string}>}
 *   kindが'text'か'url'の部品の並び
 */
function splitTextWithUrls(text) {
  const parts = [];
  const urlPattern = /https?:\/\/[^\s<>"'。、）」』】)\]}]+/g;
  let lastIndex = 0;
  let match;
  while ((match = urlPattern.exec(text)) !== null) {
    let urlText = match[0];
    // 末尾の句読点・閉じ括弧はURLに含めない。
    const trailingPunctuation = urlText.match(/[.,;:!?。、）」』】]+$/);
    if (trailingPunctuation) {
      urlText = urlText.slice(0, -trailingPunctuation[0].length);
    }
    if (match.index > lastIndex) {
      parts.push({ kind: 'text', text: text.slice(lastIndex, match.index) });
    }
    parts.push({ kind: 'url', text: urlText });
    lastIndex = match.index + urlText.length;
    urlPattern.lastIndex = lastIndex;
  }
  if (lastIndex < text.length) {
    parts.push({ kind: 'text', text: text.slice(lastIndex) });
  }
  return parts;
}

/**
 * IRCのタグ文字列をオブジェクトへ分解する。
 * 値の中の \s（空白）・\:（セミコロン）・\\（バックスラッシュ）等の
 * エスケープも戻す。
 *
 * @param {string} tagText "key=value;key=value" 形式（先頭の@は除く）
 * @returns {object} タグの辞書
 */
function parseIrcTags(tagText) {
  const tags = {};
  for (const pair of String(tagText || '').split(';')) {
    if (pair === '') {
      continue;
    }
    const equalIndex = pair.indexOf('=');
    if (equalIndex < 0) {
      tags[pair] = '';
    } else {
      tags[pair.slice(0, equalIndex)] = pair
        .slice(equalIndex + 1)
        .replace(/\\s/g, ' ')
        .replace(/\\:/g, ';')
        .replace(/\\r/g, '\r')
        .replace(/\\n/g, '\n')
        .replace(/\\\\/g, '\\');
    }
  }
  return tags;
}

/**
 * IRCの1行を、タグ・送信元・コマンド・引数・末尾テキストへ分解する。
 *
 * @param {string} line IRCの行
 * @returns {{tags: object, prefix: string, command: string,
 *   params: string[], trailing: string|null}|null} 読めなければnull
 */
function parseIrcLine(line) {
  if (typeof line !== 'string' || line === '') {
    return null;
  }
  const match = line.match(/^(?:@(\S+) )?(?::(\S+) )?(\S+)(?: (.*))?$/);
  if (!match) {
    return null;
  }
  const [, tagText, prefix, command, restText] = match;
  const params = [];
  let trailing = null;
  if (restText !== undefined) {
    const trailingIndex = restText.indexOf(' :');
    const paramsText =
      trailingIndex >= 0 ? restText.slice(0, trailingIndex) : restText;
    if (trailingIndex >= 0) {
      trailing = restText.slice(trailingIndex + 2);
    } else if (paramsText.startsWith(':')) {
      trailing = paramsText.slice(1);
    }
    if (trailing === null || trailingIndex >= 0) {
      for (const param of paramsText.split(' ')) {
        if (param !== '') {
          params.push(param);
        }
      }
    }
  }
  return {
    tags: tagText ? parseIrcTags(tagText) : {},
    prefix: prefix || '',
    command,
    params,
    trailing,
  };
}

/**
 * IRCの1行を、画面側で使うイベントへ変換する。
 *
 * 対応するもの:
 *   PRIVMSG   : コメント
 *   CLEARMSG  : コメント1件の削除（NGワード等で消されたもの）
 *   CLEARCHAT : BAN・タイムアウト（対象なしならチャット全体のクリア）
 *   ROOMSTATE : チャットルーム情報（チャンネルの数値IDが分かる）
 *   PING      : 接続維持の確認（PONGを返す必要がある）
 *   NOTICE    : Twitchからのお知らせ
 *
 * @param {string} line IRCの行
 * @returns {object|null} イベント。対応しない行はnull
 */
function ircLineToEvent(line) {
  const parsedLine = parseIrcLine(line);
  if (!parsedLine) {
    return null;
  }
  const { tags, prefix, command, trailing } = parsedLine;

  if (command === 'PING') {
    return { kind: 'ping' };
  }

  if (command === 'PRIVMSG' && trailing !== null) {
    const loginMatch = prefix.match(/^([^!]+)!/);
    const senderLogin = loginMatch ? loginMatch[1].toLowerCase() : '';
    // /me のアクションは \x01ACTION 本文\x01 の形で届く。
    const actionMatch = trailing.match(/^\u0001ACTION (.*)\u0001$/s);
    const badgeTypes = String(tags.badges || '')
      .split(',')
      .map((badge) => badge.split('/')[0])
      .filter((badgeType) => badgeType !== '');
    return {
      kind: 'comment',
      message: {
        id: tags.id || null,
        content: actionMatch ? actionMatch[1] : trailing,
        emotesTag: tags.emotes || '',
        isAction: Boolean(actionMatch),
        sentAtMilliseconds: Number(tags['tmi-sent-ts']) || null,
        sender: {
          username: tags['display-name'] || senderLogin,
          login: senderLogin,
          color: tags.color || null,
          badgeTypes,
        },
      },
    };
  }

  if (command === 'CLEARMSG') {
    return {
      kind: 'deleted',
      messageId: tags['target-msg-id'] || null,
      targetLogin: (tags.login || '').toLowerCase() || null,
    };
  }

  if (command === 'CLEARCHAT') {
    const banDurationSeconds = Number(tags['ban-duration']);
    return {
      kind: 'clearchat',
      // 対象がいればBAN・タイムアウト、いなければ全体クリア。
      targetLogin: trailing ? trailing.toLowerCase() : null,
      banDurationSeconds:
        Number.isFinite(banDurationSeconds) && banDurationSeconds > 0
          ? banDurationSeconds
          : null,
    };
  }

  if (command === 'ROOMSTATE') {
    return { kind: 'roomstate', roomId: tags['room-id'] || null };
  }

  if (command === 'NOTICE') {
    return {
      kind: 'notice',
      noticeId: tags['msg-id'] || null,
      message: trailing || '',
    };
  }

  return null;
}

/**
 * 過去コメント取得サービスの応答（IRCの行の並び）を、
 * コメントの並び（古い順）へ変換する。
 *
 * @param {string[]} lines IRCの行の並び
 * @returns {object[]} コメントの並び
 */
function parseRecentMessages(lines) {
  if (!Array.isArray(lines)) {
    return [];
  }
  const messages = [];
  for (const line of lines) {
    const event = ircLineToEvent(line);
    if (event && event.kind === 'comment') {
      messages.push(event.message);
    }
  }
  // 送信時刻が分かるものは、その順にそろえる（並びは安定ソートで保つ）。
  messages.sort((firstMessage, secondMessage) => {
    const firstTime = firstMessage.sentAtMilliseconds || 0;
    const secondTime = secondMessage.sentAtMilliseconds || 0;
    return firstTime - secondTime;
  });
  return messages;
}

/**
 * エモート表（名前→画像URL）からURLを引く。
 * 表はMapでも通常のオブジェクトでも受け付ける。
 *
 * @param {Map|object|null} emoteTable エモート表
 * @param {string} emoteName エモート名
 * @returns {string|null} 画像URL。無ければnull
 */
function lookupEmoteUrl(emoteTable, emoteName) {
  if (!emoteTable) {
    return null;
  }
  const emoteUrl =
    typeof emoteTable.get === 'function'
      ? emoteTable.get(emoteName)
      : emoteTable[emoteName];
  return typeof emoteUrl === 'string' && emoteUrl !== '' ? emoteUrl : null;
}


/**
 * Unicode絵文字1件分の、Microsoft Fluent Emoji画像URLを作る。
 *
 * 絵文字はOSのフォントで描くと端末ごとに絵柄が変わるため、
 * Windows（PCのTwitch公式サイト）と同じFluentの絵柄の画像で固定する。
 * ファイル名はコードポイントを4桁以上の16進数にして
 * ハイフンでつないだ形。©や❤のような記号系は、異体字セレクタ
 * （U+FE0F）付きの名前しか無いため、無ければ補う。
 *
 * @param {string} emojiText 絵文字の文字列
 * @returns {string} Fluent Emoji画像のURL
 */
function buildFluentEmojiUrl(emojiText) {
  const codePoints = Array.from(emojiText).map((character) =>
    character.codePointAt(0),
  );
  const isSymbolWithoutVariationSelector =
    !codePoints.includes(0xfe0f) &&
    codePoints.every((codePoint) => codePoint < 0x1f000);
  if (isSymbolWithoutVariationSelector) {
    codePoints.splice(1, 0, 0xfe0f);
  }
  const fileName = codePoints
    .map((codePoint) => codePoint.toString(16).padStart(4, '0'))
    .join('-');
  return `https://cdn.jsdelivr.net/npm/@lobehub/fluent-emoji-modern@1.0.0/assets/${fileName}.svg`;
}

/**
 * テキストを、通常テキストとUnicode絵文字の部品に分ける。
 * 国旗（地域表示記号2つ）、キーキャップ（数字+U+20E3）、
 * 肌色修飾やZWJでつながる絵文字も1件として扱う。
 *
 * @param {string} text テキスト
 * @returns {Array<{kind: string, text?: string, name?: string, url?: string}>}
 *   kindが'text'ならtext、'emoji'ならnameとurlを持つ部品の並び
 */
function splitTextWithEmoji(text) {
  const emojiPattern =
    /(?:\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})*(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})*)*)/gu;
  const parts = [];
  let lastIndex = 0;
  for (const match of String(text).matchAll(emojiPattern)) {
    if (match.index > lastIndex) {
      parts.push({ kind: 'text', text: text.slice(lastIndex, match.index) });
    }
    parts.push({
      kind: 'emoji',
      name: match[0],
      url: buildFluentEmojiUrl(match[0]),
    });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    parts.push({ kind: 'text', text: text.slice(lastIndex) });
  }
  return parts;
}

/**
 * コメント本文を、通常テキストとエモート画像の部品に分解する。
 *
 * 公式エモートはIRCタグの位置情報（エモートID:開始-終了）で切り分け、
 * 残りのテキストは空白区切りの単語ごとに
 * 7TV / BetterTTV / FrankerFaceZ のエモート表と照合する。
 * 位置はUnicodeコードポイント単位なので、本文もコードポイント配列で扱う。
 *
 * @param {string} content コメント本文
 * @param {string} emotesTag IRCタグのemotes値
 * @param {Map|object|null} thirdPartyEmotes 外部エモート表（名前→画像URL）
 * @returns {Array<{kind: string, text?: string, name?: string, url?: string}>}
 *   kindが'text'ならtext、'emote'ならnameとurlを持つ部品の並び
 */
function buildCommentParts(content, emotesTag, thirdPartyEmotes) {
  const parts = [];

  /**
   * テキスト部品を足す。直前もテキストならつなげる。
   *
   * @param {string} text 足すテキスト
   */
  function pushTextPart(text) {
    if (text === '') {
      return;
    }
    // Unicode絵文字はFluent絵文字画像の部品に分ける。
    for (const part of splitTextWithEmoji(text)) {
      const previousPart = parts[parts.length - 1];
      if (part.kind === 'text' && previousPart && previousPart.kind === 'text') {
        previousPart.text += part.text;
      } else {
        parts.push(part);
      }
    }
  }

  /**
   * テキスト断片を、外部エモートで分割しながら足す。
   *
   * @param {string} text テキスト断片
   */
  function pushTextWithThirdPartyEmotes(text) {
    if (!thirdPartyEmotes) {
      pushTextPart(text);
      return;
    }
    // 空白を保持したまま単語へ分ける。
    for (const token of text.split(/(\s+)/)) {
      if (token === '') {
        continue;
      }
      const emoteUrl = lookupEmoteUrl(thirdPartyEmotes, token);
      if (emoteUrl) {
        parts.push({ kind: 'emote', name: token, url: emoteUrl });
      } else {
        pushTextPart(token);
      }
    }
  }

  const codePoints = Array.from(String(content || ''));
  const emoteRanges = [];
  if (emotesTag) {
    for (const emoteEntry of String(emotesTag).split('/')) {
      const [emoteId, rangesText] = emoteEntry.split(':');
      if (!emoteId || !rangesText) {
        continue;
      }
      for (const rangeText of rangesText.split(',')) {
        const [startText, endText] = rangeText.split('-');
        const start = Number(startText);
        const end = Number(endText);
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
          emoteRanges.push({ emoteId, start, end });
        }
      }
    }
    emoteRanges.sort((firstRange, secondRange) => firstRange.start - secondRange.start);
  }

  let cursor = 0;
  for (const range of emoteRanges) {
    if (range.start < cursor || range.start >= codePoints.length) {
      continue;
    }
    if (range.start > cursor) {
      pushTextWithThirdPartyEmotes(
        codePoints.slice(cursor, range.start).join(''),
      );
    }
    const emoteName = codePoints
      .slice(range.start, Math.min(range.end + 1, codePoints.length))
      .join('');
    parts.push({
      kind: 'emote',
      name: emoteName,
      url:
        'https://static-cdn.jtvnw.net/emoticons/v2/' +
        `${encodeURIComponent(range.emoteId)}/default/dark/2.0`,
    });
    cursor = range.end + 1;
  }
  if (cursor < codePoints.length) {
    pushTextWithThirdPartyEmotes(codePoints.slice(cursor).join(''));
  }
  return parts;
}

/**
 * 7TVのエモート一覧を表へ入れる。
 *
 * @param {Map} emoteTable 入れる先の表（名前→画像URL）
 * @param {Array<object>} emotes 7TV APIのemotes配列
 */
function addSevenTvEmotes(emoteTable, emotes) {
  for (const emote of Array.isArray(emotes) ? emotes : []) {
    const hostUrl =
      emote && emote.data && emote.data.host ? emote.data.host.url : null;
    const files =
      emote && emote.data && emote.data.host && Array.isArray(emote.data.host.files)
        ? emote.data.host.files
        : [];
    if (!emote || !emote.name || !hostUrl || files.length === 0) {
      continue;
    }
    // コメントの大きさには2xのwebpで十分で、通信量も抑えられる。
    const webpFiles = files.filter((file) => file.format === 'WEBP');
    const candidateFiles = webpFiles.length > 0 ? webpFiles : files;
    const chosenFile =
      candidateFiles.find((file) => file.name.startsWith('2x.')) ||
      candidateFiles[candidateFiles.length - 1];
    emoteTable.set(emote.name, `https:${hostUrl}/${chosenFile.name}`);
  }
}

/**
 * BetterTTVのエモート一覧を表へ入れる。
 *
 * @param {Map} emoteTable 入れる先の表（名前→画像URL）
 * @param {Array<object>} emotes BetterTTV APIのエモート配列
 */
function addBttvEmotes(emoteTable, emotes) {
  for (const emote of Array.isArray(emotes) ? emotes : []) {
    if (!emote || !emote.code || !emote.id) {
      continue;
    }
    emoteTable.set(
      emote.code,
      `https://cdn.betterttv.net/emote/${emote.id}/2x.${emote.imageType || 'png'}`,
    );
  }
}

/**
 * FrankerFaceZのエモートセットを表へ入れる。
 *
 * @param {Map} emoteTable 入れる先の表（名前→画像URL）
 * @param {object} sets FrankerFaceZ APIのsetsオブジェクト
 */
function addFfzEmotes(emoteTable, sets) {
  for (const set of Object.values(sets && typeof sets === 'object' ? sets : {})) {
    const emoticons =
      set && Array.isArray(set.emoticons) ? set.emoticons : [];
    for (const emoticon of emoticons) {
      const urls = emoticon && emoticon.urls ? emoticon.urls : {};
      const url = urls['2'] || urls['1'] || urls['4'];
      if (emoticon && emoticon.name && url) {
        emoteTable.set(
          emoticon.name,
          url.startsWith('//') ? `https:${url}` : url,
        );
      }
    }
  }
}

/**
 * 各サービスの応答から、外部エモート表（名前→画像URL）を作る。
 * 同名の場合はチャンネル固有を全体共通より、7TVをBetterTTVより、
 * BetterTTVをFrankerFaceZより優先する（後から入れたものが勝つ）。
 *
 * @param {object} rawResponses 各サービスの応答（取れなかったものはnull）
 * @returns {Map} エモート表
 */
function buildEmoteTable(rawResponses) {
  const responses =
    rawResponses && typeof rawResponses === 'object' ? rawResponses : {};
  const emoteTable = new Map();
  addFfzEmotes(emoteTable, responses.ffzGlobal && responses.ffzGlobal.sets);
  addFfzEmotes(emoteTable, responses.ffzRoom && responses.ffzRoom.sets);
  addBttvEmotes(emoteTable, responses.bttvGlobal);
  addBttvEmotes(
    emoteTable,
    responses.bttvChannel && responses.bttvChannel.channelEmotes,
  );
  addBttvEmotes(
    emoteTable,
    responses.bttvChannel && responses.bttvChannel.sharedEmotes,
  );
  addSevenTvEmotes(
    emoteTable,
    responses.sevenTvGlobal && responses.sevenTvGlobal.emotes,
  );
  addSevenTvEmotes(
    emoteTable,
    responses.sevenTvChannel &&
      responses.sevenTvChannel.emote_set &&
      responses.sevenTvChannel.emote_set.emotes,
  );
  return emoteTable;
}

/**
 * 読み上げ用の文字列を作る。エモートとURLは読み上げない。
 *
 * @param {Array<object>} parts buildCommentPartsの部品の並び
 * @param {{senderName: string, readSenderName: boolean, shortenLongText: boolean}} options
 * @returns {string} 読み上げる文字列。空なら読み上げ対象なし
 */
function buildSpeechText(parts, options) {
  let speechText = (Array.isArray(parts) ? parts : [])
    .filter((part) => part.kind === 'text')
    .map((part) => part.text)
    .join(' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (options.shortenLongText && speechText.length > 50) {
    speechText = `${speechText.slice(0, 50)}、以下省略`;
  }
  if (speechText === '') {
    return '';
  }
  if (options.readSenderName && options.senderName) {
    return `${options.senderName}、${speechText}`;
  }
  return speechText;
}

/**
 * 連投荒らし規制の判定器を作る。
 *
 * 規制の内容:
 *   - 同じ投稿者が同じ本文を10秒以内に繰り返したら、2回目以降を外す。
 *   - 同じ投稿者が3秒の間に6件以上送ったら、6件目以降を外す。
 *
 * @returns {{shouldSuppress: function(string, string, number): boolean, reset: function(): void}}
 *   shouldSuppress(投稿者キー, 本文, 現在時刻ミリ秒) がtrueなら表示しない
 */
function createSpamFilter() {
  const recentMessagesBySender = new Map();

  function shouldSuppress(senderKey, content, nowMilliseconds) {
    const recentMessages = (recentMessagesBySender.get(senderKey) || []).filter(
      (entry) => nowMilliseconds - entry.timeMilliseconds < 10000,
    );

    const isSameContentRepeated = recentMessages.some(
      (entry) => entry.content === content,
    );
    const messagesWithinThreeSeconds = recentMessages.filter(
      (entry) => nowMilliseconds - entry.timeMilliseconds < 3000,
    ).length;

    recentMessages.push({ content, timeMilliseconds: nowMilliseconds });
    recentMessagesBySender.set(senderKey, recentMessages);

    return isSameContentRepeated || messagesWithinThreeSeconds >= 5;
  }

  function reset() {
    recentMessagesBySender.clear();
  }

  return { shouldSuppress, reset };
}

/**
 * 秒数を「時:分:秒」または「分:秒」の表示にする（配信経過時間用）。
 *
 * @param {number} totalSeconds 経過秒数
 * @returns {string} 表示文字列
 */
function formatElapsedTime(totalSeconds) {
  const safeSeconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const seconds = safeSeconds % 60;
  const paddedMinutes = String(minutes).padStart(2, '0');
  const paddedSeconds = String(seconds).padStart(2, '0');
  if (hours > 0) {
    return `${hours}:${paddedMinutes}:${paddedSeconds}`;
  }
  return `${paddedMinutes}:${paddedSeconds}`;
}

/**
 * BAN・タイムアウトの表示文面を作る。
 * TwitchのIRCでは解除（unban）の通知は届かないため、対象はこの2つだけ。
 *
 * @param {{targetLogin: string|null, banDurationSeconds: number|null}} clearchatEvent
 *   CLEARCHATイベント
 * @returns {string|null} 表示文面。対象が分からなければnull
 */
function buildModerationMessage(clearchatEvent) {
  if (!clearchatEvent || !clearchatEvent.targetLogin) {
    return null;
  }
  const targetLogin = clearchatEvent.targetLogin;
  const durationSeconds = clearchatEvent.banDurationSeconds;
  if (!durationSeconds) {
    return `${targetLogin} がBANされました`;
  }
  let durationText;
  if (durationSeconds < 60) {
    durationText = `${durationSeconds}秒間`;
  } else if (durationSeconds < 3600) {
    durationText = `約${Math.round(durationSeconds / 60)}分間`;
  } else {
    const hours = Math.floor(durationSeconds / 3600);
    const minutes = Math.round((durationSeconds % 3600) / 60);
    durationText =
      minutes > 0 ? `約${hours}時間${minutes}分間` : `約${hours}時間`;
  }
  return `${targetLogin} がタイムアウトされました（${durationText}）`;
}

/**
 * 投稿者がBotかどうかを判定する。
 *
 * TwitchにはBot専用バッジが無いため、よく知られたBotアカウント名で判定する。
 * チャンネル固有のBotは「非表示にする名前」リストで足せる。
 *
 * @param {{username: string, login: string, badgeTypes: string[]}} sender 投稿者
 * @returns {boolean} Botならtrue
 */
function isBotSender(sender) {
  if (!sender) {
    return false;
  }
  const badgeTypes = Array.isArray(sender.badgeTypes) ? sender.badgeTypes : [];
  if (badgeTypes.includes('bot')) {
    return true;
  }
  const knownBotLogins = new Set([
    'ankhbot',
    'chatbot',
    'deepbot',
    'fossabot',
    'kofistreambot',
    'moobot',
    'nightbot',
    'own3d',
    'scorpbot',
    'sery_bot',
    'soundalerts',
    'stay_hydrated_bot',
    'streamlabs',
    'streamelements',
    'wizebot',
  ]);
  const senderLogin =
    typeof sender.login === 'string' ? sender.login.toLowerCase() : '';
  return knownBotLogins.has(senderLogin);
}

/**
 * 投稿者が「非表示にする名前」リストに入っているかを判定する。
 * Bot非表示設定とは独立に、常時適用されるNGリストとして使う。
 * loginと表示名のどちらで書いても効く。
 *
 * @param {{username: string, login: string}} sender 投稿者
 * @param {string} hiddenNamesText 隠す名前の文字列（カンマ・空白・改行区切り）
 * @returns {boolean} リストに入っていればtrue
 */
function isHiddenNameSender(sender, hiddenNamesText) {
  if (!sender) {
    return false;
  }
  const hiddenNames = new Set(
    String(hiddenNamesText || '')
      .split(/[,、\s]+/)
      .map((name) => name.trim().toLowerCase())
      .filter((name) => name !== ''),
  );
  if (hiddenNames.size === 0) {
    return false;
  }
  const senderNames = [sender.username, sender.login]
    .filter((name) => typeof name === 'string')
    .map((name) => name.toLowerCase());
  return senderNames.some((name) => hiddenNames.has(name));
}

/**
 * 名前の色を設定していない投稿者へ、Twitch既定のパレットから色を割り当てる。
 * 同じloginにはいつも同じ色になる。
 *
 * @param {string} login 投稿者のlogin
 * @returns {string} #rrggbb形式の色
 */
function defaultNameColor(login) {
  const palette = [
    '#ff0000',
    '#0000ff',
    '#00ff00',
    '#b22222',
    '#ff7f50',
    '#9acd32',
    '#ff4500',
    '#2e8b57',
    '#daa520',
    '#d2691e',
    '#5f9ea0',
    '#1e90ff',
    '#ff69b4',
    '#8a2be2',
    '#00ff7f',
  ];
  const loginText = String(login || '');
  let hashValue = 0;
  for (let index = 0; index < loginText.length; index += 1) {
    hashValue += loginText.charCodeAt(index);
  }
  return palette[hashValue % palette.length];
}

/**
 * 滑らかスクロールの次の位置を計算する。
 *
 * 残りの距離に対して一定割合だけ進むため、最初は速く、
 * 最下部へ近づくほどゆっくりになる（行き過ぎることはない）。
 * 新着が途中で増えて目標位置が伸びても、そのまま追いかけ続けられる。
 *
 * @param {number} currentScrollTop 現在のスクロール位置（px）
 * @param {number} targetScrollTop 目標のスクロール位置（px）
 * @param {number} elapsedMilliseconds 前回の描画からの経過時間（ミリ秒）
 * @returns {number} 次のスクロール位置（px）
 */
function calculateSmoothScrollTop(
  currentScrollTop,
  targetScrollTop,
  elapsedMilliseconds,
) {
  const remainingDistance = targetScrollTop - currentScrollTop;
  if (Math.abs(remainingDistance) <= 0.5) {
    return targetScrollTop;
  }
  // 描画が長く止まっていた場合でも、一気に飛ばないよう経過時間を抑える。
  const cappedElapsedMilliseconds = Math.min(
    Math.max(elapsedMilliseconds, 0),
    50,
  );
  const progressRatio = 1 - Math.exp(-cappedElapsedMilliseconds / 90);
  const nextScrollTop = currentScrollTop + remainingDistance * progressRatio;
  if (Math.abs(targetScrollTop - nextScrollTop) <= 0.5) {
    return targetScrollTop;
  }
  return nextScrollTop;
}

/**
 * TwitchのGraphQL応答（user）を、画面側で使う形へそろえる。
 *
 * @param {object} rawUser GraphQLのuserオブジェクト
 * @returns {object|null} 画面側で使うチャンネル情報。無ければnull
 */
function normalizeChannelInfo(rawUser) {
  if (!rawUser || typeof rawUser !== 'object' || !rawUser.login) {
    return null;
  }
  const followersCount =
    rawUser.followers && Number.isFinite(rawUser.followers.totalCount)
      ? rawUser.followers.totalCount
      : 0;
  const rawStream =
    rawUser.stream && typeof rawUser.stream === 'object'
      ? rawUser.stream
      : null;
  return {
    channelId: rawUser.id != null ? String(rawUser.id) : null,
    login: String(rawUser.login).toLowerCase(),
    displayName:
      typeof rawUser.displayName === 'string' && rawUser.displayName !== ''
        ? rawUser.displayName
        : String(rawUser.login),
    profilePicUrl: rawUser.profileImageURL || null,
    followersCount,
    livestream: rawStream
      ? {
          viewerCount: Number.isFinite(rawStream.viewersCount)
            ? rawStream.viewersCount
            : 0,
          startedAt: rawStream.createdAt || null,
        }
      : null,
  };
}

// ブラウザ（renderer）ではwindowへ、Node（テスト）ではmoduleへ渡す。
const logicExports = {
  parseChannelLogin,
  hexColorToRgba,
  splitTextWithUrls,
  parseIrcTags,
  parseIrcLine,
  ircLineToEvent,
  parseRecentMessages,
  buildCommentParts,
  buildEmoteTable,
  buildSpeechText,
  createSpamFilter,
  formatElapsedTime,
  buildModerationMessage,
  isBotSender,
  isHiddenNameSender,
  defaultNameColor,
  calculateSmoothScrollTop,
  normalizeChannelInfo,
};
if (typeof module !== 'undefined' && module.exports) {
  module.exports = logicExports;
} else {
  window.TwitchViewerLogic = logicExports;
}
})();
