'use strict';

/*
 * logic.js の単体テスト。実行は `npm test`。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseChannelLogin,
  hexColorToRgba,
  splitTextWithUrls,
  parseIrcTags,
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
} = require('../frontend/logic.js');

test('parseChannelLogin: URLとloginの両方を受け付ける', () => {
  assert.equal(parseChannelLogin('k4sen'), 'k4sen');
  assert.equal(parseChannelLogin('K4SEN'), 'k4sen');
  assert.equal(parseChannelLogin('https://www.twitch.tv/k4sen'), 'k4sen');
  assert.equal(parseChannelLogin('https://twitch.tv/kato_junichi0817?x=1'), 'kato_junichi0817');
  assert.equal(parseChannelLogin('twitch.tv/popout/k4sen/chat'), 'k4sen');
  assert.equal(parseChannelLogin('  twitch.tv/k4sen  '), 'k4sen');
  assert.equal(parseChannelLogin(''), null);
  assert.equal(parseChannelLogin('https://www.twitch.tv/'), null);
  assert.equal(parseChannelLogin('https://www.twitch.tv/videos/12345'), null);
  assert.equal(parseChannelLogin('日本語'), null);
  assert.equal(parseChannelLogin('https://example.com/k4sen'), null);
});

test('hexColorToRgba: 不透明度付きの色にする', () => {
  assert.equal(hexColorToRgba('#000000', 100), 'rgba(0, 0, 0, 1)');
  assert.equal(hexColorToRgba('#ffffff', 50), 'rgba(255, 255, 255, 0.5)');
  assert.equal(hexColorToRgba('#9146ff', 0), 'rgba(145, 70, 255, 0)');
  assert.equal(hexColorToRgba('#9146ff', 150), 'rgba(145, 70, 255, 1)');
  assert.equal(hexColorToRgba('red', 50), 'red');
});

test('parseIrcTags: タグとエスケープを分解する', () => {
  const tags = parseIrcTags(
    'display-name=たろう\\s太郎;color=#FF0000;badges=subscriber/12,moderator/1;emotes=',
  );
  assert.equal(tags['display-name'], 'たろう 太郎');
  assert.equal(tags.color, '#FF0000');
  assert.equal(tags.badges, 'subscriber/12,moderator/1');
  assert.equal(tags.emotes, '');
});

test('ircLineToEvent: PRIVMSGをコメントへ変換する', () => {
  const event = ircLineToEvent(
    '@badges=subscriber/12;color=#1E90FF;display-name=たろう;emotes=25:0-4;' +
      'id=message-uuid;room-id=123;tmi-sent-ts=1700000000000 ' +
      ':taro!taro@taro.tmi.twitch.tv PRIVMSG #k4sen :Kappa こんにちは',
  );
  assert.equal(event.kind, 'comment');
  assert.deepEqual(event.message, {
    id: 'message-uuid',
    content: 'Kappa こんにちは',
    emotesTag: '25:0-4',
    isAction: false,
    sentAtMilliseconds: 1700000000000,
    sender: {
      username: 'たろう',
      login: 'taro',
      color: '#1E90FF',
      badgeTypes: ['subscriber'],
    },
  });
});

test('ircLineToEvent: /meアクションと色なし・表示名なし', () => {
  const event = ircLineToEvent(
    ':taro!taro@taro.tmi.twitch.tv PRIVMSG #k4sen :\u0001ACTION 草を生やす\u0001',
  );
  assert.equal(event.message.content, '草を生やす');
  assert.equal(event.message.isAction, true);
  assert.equal(event.message.sender.username, 'taro');
  assert.equal(event.message.sender.color, null);
});

test('ircLineToEvent: 削除・BAN・タイムアウト・全体クリア・PING', () => {
  const deletedEvent = ircLineToEvent(
    '@login=warui_hito;room-id=123;target-msg-id=message-uuid ' +
      ':tmi.twitch.tv CLEARMSG #k4sen :消されたコメント',
  );
  assert.deepEqual(deletedEvent, {
    kind: 'deleted',
    messageId: 'message-uuid',
    targetLogin: 'warui_hito',
  });

  const banEvent = ircLineToEvent(
    '@room-id=123 :tmi.twitch.tv CLEARCHAT #k4sen :warui_hito',
  );
  assert.deepEqual(banEvent, {
    kind: 'clearchat',
    targetLogin: 'warui_hito',
    banDurationSeconds: null,
  });

  const timeoutEvent = ircLineToEvent(
    '@ban-duration=600;room-id=123 :tmi.twitch.tv CLEARCHAT #k4sen :warui_hito',
  );
  assert.equal(timeoutEvent.banDurationSeconds, 600);

  const clearEvent = ircLineToEvent('@room-id=123 :tmi.twitch.tv CLEARCHAT #k4sen');
  assert.equal(clearEvent.targetLogin, null);

  assert.deepEqual(ircLineToEvent('PING :tmi.twitch.tv'), { kind: 'ping' });
  assert.equal(ircLineToEvent(':tmi.twitch.tv 001 justinfan123 :Welcome'), null);
  assert.equal(ircLineToEvent(''), null);
});

test('parseRecentMessages: IRC行の並びを古い順のコメントへ変換する', () => {
  const messages = parseRecentMessages([
    '@display-name=二郎;id=second;tmi-sent-ts=2000 :jiro!jiro@jiro.tmi.twitch.tv PRIVMSG #k4sen :2件目',
    '@display-name=一郎;id=first;tmi-sent-ts=1000 :ichiro!ichiro@ichiro.tmi.twitch.tv PRIVMSG #k4sen :1件目',
    ':tmi.twitch.tv ROOMSTATE #k4sen',
  ]);
  assert.deepEqual(
    messages.map((message) => message.id),
    ['first', 'second'],
  );
  assert.deepEqual(parseRecentMessages(null), []);
});

test('buildCommentParts: 公式エモートと外部エモートに分解する', () => {
  const thirdPartyEmotes = new Map([
    ['KEKW', 'https://cdn.7tv.app/emote/xxx/2x.webp'],
  ]);
  const parts = buildCommentParts('Kappa KEKW 草', '25:0-4', thirdPartyEmotes);
  assert.deepEqual(parts, [
    {
      kind: 'emote',
      name: 'Kappa',
      url: 'https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/2.0',
    },
    { kind: 'text', text: ' ' },
    { kind: 'emote', name: 'KEKW', url: 'https://cdn.7tv.app/emote/xxx/2x.webp' },
    { kind: 'text', text: ' 草' },
  ]);
  // エモートが無ければテキスト1件。絵文字が混ざっても位置がずれない。
  assert.deepEqual(buildCommentParts('こんにちは', '', null), [
    { kind: 'text', text: 'こんにちは' },
  ]);
  const emojiParts = buildCommentParts('😀Kappa', '25:1-5', null);
  assert.equal(emojiParts[0].kind, 'emoji');
  assert.equal(emojiParts[0].name, '😀');
  assert.equal(emojiParts[1].name, 'Kappa');
});

test('buildEmoteTable: 各サービスの応答を表へまとめ、優先順位を守る', () => {
  const emoteTable = buildEmoteTable({
    sevenTvGlobal: {
      emotes: [
        {
          name: 'KEKW',
          data: {
            host: {
              url: '//cdn.7tv.app/emote/global',
              files: [
                { name: '1x.webp', format: 'WEBP' },
                { name: '2x.webp', format: 'WEBP' },
                { name: '4x.webp', format: 'WEBP' },
              ],
            },
          },
        },
      ],
    },
    sevenTvChannel: {
      emote_set: {
        emotes: [
          {
            name: 'KEKW',
            data: {
              host: {
                url: '//cdn.7tv.app/emote/channel',
                files: [{ name: '2x.webp', format: 'WEBP' }],
              },
            },
          },
        ],
      },
    },
    bttvGlobal: [{ code: 'CiGrip', id: 'bttv-id', imageType: 'png' }],
    bttvChannel: {
      channelEmotes: [{ code: 'ChannelEmote', id: 'channel-id', imageType: 'gif' }],
      sharedEmotes: [],
    },
    ffzGlobal: {
      sets: {
        3: {
          emoticons: [
            { name: 'ZrehplaR', urls: { 1: '//cdn.frankerfacez.com/emote/9/1', 2: '//cdn.frankerfacez.com/emote/9/2' } },
          ],
        },
      },
    },
    ffzRoom: null,
  });
  // 同名はチャンネル固有が勝ち、2xが選ばれる。
  assert.equal(emoteTable.get('KEKW'), 'https://cdn.7tv.app/emote/channel/2x.webp');
  assert.equal(emoteTable.get('CiGrip'), 'https://cdn.betterttv.net/emote/bttv-id/2x.png');
  assert.equal(emoteTable.get('ChannelEmote'), 'https://cdn.betterttv.net/emote/channel-id/2x.gif');
  assert.equal(emoteTable.get('ZrehplaR'), 'https://cdn.frankerfacez.com/emote/9/2');
  assert.equal(buildEmoteTable(null).size, 0);
});

test('buildSpeechText: エモートとURLは読み上げない', () => {
  const baseOptions = {
    senderName: 'たろう',
    readSenderName: false,
    shortenLongText: false,
  };
  const parts = [
    { kind: 'text', text: 'こんにちは ' },
    { kind: 'emote', name: 'KEKW', url: 'https://example.com/kekw.webp' },
    { kind: 'text', text: ' 見て https://example.com/abc ね' },
  ];
  assert.equal(buildSpeechText(parts, baseOptions), 'こんにちは 見て ね');
  assert.equal(
    buildSpeechText([{ kind: 'emote', name: 'KEKW', url: 'x' }], baseOptions),
    '',
  );
  assert.equal(
    buildSpeechText(parts, { ...baseOptions, readSenderName: true }),
    'たろう、こんにちは 見て ね',
  );
  const longParts = [{ kind: 'text', text: 'あ'.repeat(60) }];
  assert.equal(
    buildSpeechText(longParts, { ...baseOptions, shortenLongText: true }),
    `${'あ'.repeat(50)}、以下省略`,
  );
});

test('createSpamFilter: 同じ文の繰り返しと大量連投を外す', () => {
  const spamFilter = createSpamFilter();
  assert.equal(spamFilter.shouldSuppress('user-a', '草', 0), false);
  assert.equal(spamFilter.shouldSuppress('user-a', '草', 1000), true);
  assert.equal(spamFilter.shouldSuppress('user-b', '草', 1000), false);
  assert.equal(spamFilter.shouldSuppress('user-a', '草', 20000), false);

  const rapidFilter = createSpamFilter();
  for (let count = 0; count < 5; count += 1) {
    assert.equal(
      rapidFilter.shouldSuppress('user-c', `文${count}`, count * 100),
      false,
    );
  }
  assert.equal(rapidFilter.shouldSuppress('user-c', '文5', 500), true);
});

test('formatElapsedTime: 経過時間の表示', () => {
  assert.equal(formatElapsedTime(0), '00:00');
  assert.equal(formatElapsedTime(147), '02:27');
  assert.equal(formatElapsedTime(3725), '1:02:05');
});

test('buildModerationMessage: BAN・タイムアウトの文面', () => {
  assert.equal(
    buildModerationMessage({ targetLogin: 'warui_hito', banDurationSeconds: null }),
    'warui_hito がBANされました',
  );
  assert.equal(
    buildModerationMessage({ targetLogin: 'warui_hito', banDurationSeconds: 600 }),
    'warui_hito がタイムアウトされました（約10分間）',
  );
  assert.equal(
    buildModerationMessage({ targetLogin: 'warui_hito', banDurationSeconds: 30 }),
    'warui_hito がタイムアウトされました（30秒間）',
  );
  assert.equal(
    buildModerationMessage({ targetLogin: 'warui_hito', banDurationSeconds: 5400 }),
    'warui_hito がタイムアウトされました（約1時間30分間）',
  );
  assert.equal(buildModerationMessage({ targetLogin: null }), null);
});

test('isBotSender: 既知Botで判定する', () => {
  assert.equal(
    isBotSender({ username: 'Nightbot', login: 'nightbot', badgeTypes: [] }),
    true,
  );
  assert.equal(
    isBotSender({ username: 'StreamElements', login: 'streamelements', badgeTypes: [] }),
    true,
  );
  assert.equal(
    isBotSender({ username: 'human', login: 'human', badgeTypes: ['subscriber'] }),
    false,
  );
  assert.equal(isBotSender(null), false);
});

test('isHiddenNameSender: 追加で隠す名前リストで判定する', () => {
  assert.equal(
    isHiddenNameSender({ username: 'チャンネルBot', login: 'channel_bot' }, 'channel_bot, other_bot'),
    true,
  );
  assert.equal(
    isHiddenNameSender({ username: 'チャンネルBot', login: 'channel_bot' }, 'チャンネルBot'),
    true,
  );
  assert.equal(
    isHiddenNameSender({ username: 'human', login: 'human' }, 'channel_bot'),
    false,
  );
  assert.equal(isHiddenNameSender({ username: 'human', login: 'human' }, ''), false);
});

test('defaultNameColor: 同じloginには同じ色', () => {
  assert.equal(defaultNameColor('taro'), defaultNameColor('taro'));
  assert.match(defaultNameColor('taro'), /^#[0-9a-f]{6}$/);
  assert.match(defaultNameColor(''), /^#[0-9a-f]{6}$/);
});

test('splitTextWithUrls: URLをリンク部品に分ける', () => {
  const parts = splitTextWithUrls(
    '見て https://example.com/path?a=1。あと http://example.jp/x)',
  );
  assert.deepEqual(parts, [
    { kind: 'text', text: '見て ' },
    { kind: 'url', text: 'https://example.com/path?a=1' },
    { kind: 'text', text: '。あと ' },
    { kind: 'url', text: 'http://example.jp/x' },
    { kind: 'text', text: ')' },
  ]);
  assert.deepEqual(splitTextWithUrls('URLなし'), [
    { kind: 'text', text: 'URLなし' },
  ]);
});

test('calculateSmoothScrollTop: 行き過ぎずに最下部へ寄る', () => {
  const firstStep = calculateSmoothScrollTop(0, 100, 16);
  assert.ok(firstStep > 0 && firstStep < 100);
  assert.ok(calculateSmoothScrollTop(0, 100, 10000) < 100);
  assert.equal(calculateSmoothScrollTop(99.8, 100, 16), 100);
  assert.equal(calculateSmoothScrollTop(100, 100, 16), 100);
  let scrollTop = 0;
  for (let frame = 0; frame < 100 && scrollTop < 100; frame += 1) {
    const nextScrollTop = calculateSmoothScrollTop(scrollTop, 100, 16);
    assert.ok(nextScrollTop > scrollTop && nextScrollTop <= 100);
    scrollTop = nextScrollTop;
  }
  assert.equal(scrollTop, 100);
});

test('normalizeChannelInfo: GraphQLの応答を画面側の形へそろえる', () => {
  const channel = normalizeChannelInfo({
    id: '44525650',
    login: 'k4sen',
    displayName: 'k4sen',
    profileImageURL: 'https://static-cdn.jtvnw.net/x.png',
    followers: { totalCount: 123456 },
    stream: { id: 'stream-id', viewersCount: 7890, createdAt: '2026-12-28T01:00:00Z' },
  });
  assert.deepEqual(channel, {
    channelId: '44525650',
    login: 'k4sen',
    displayName: 'k4sen',
    profilePicUrl: 'https://static-cdn.jtvnw.net/x.png',
    followersCount: 123456,
    livestream: { viewerCount: 7890, startedAt: '2026-12-28T01:00:00Z' },
  });
  const offlineChannel = normalizeChannelInfo({ id: '1', login: 'someone' });
  assert.equal(offlineChannel.livestream, null);
  assert.equal(offlineChannel.displayName, 'someone');
  assert.equal(offlineChannel.followersCount, 0);
  assert.equal(normalizeChannelInfo(null), null);
  assert.equal(normalizeChannelInfo({}), null);
});

test('buildCommentParts: Unicode絵文字はNoto絵文字画像になる', () => {
  const parts = buildCommentParts('草🦧🇯🇵❤️‍🔥👍🏽1️⃣', '', null);
  assert.deepEqual(
    parts.map((part) => [part.kind, part.name || part.text]),
    [
      ['text', '草'],
      ['emoji', '🦧'],
      ['emoji', '🇯🇵'],
      ['emoji', '❤️‍🔥'],
      ['emoji', '👍🏽'],
      ['emoji', '1️⃣'],
    ],
  );
  assert.match(parts[1].url, /\/1f9a7\/128\.png$/);
  assert.match(parts[3].url, /\/2764_fe0f_200d_1f525\/128\.png$/);
  assert.match(parts[5].url, /\/0031_20e3\/128\.png$/);
});
