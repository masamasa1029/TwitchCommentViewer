'use strict';

/*
 * bridge.js（画面側と外の世界の橋渡し）
 *
 * 画面側（renderer.js）はwindow.twitchViewerの関数だけを使う。
 * exe版（Tauri）ではRust側コマンドへつなぎ、
 * Web版（GitHub Pages）ではブラウザから各サービスへ直接問い合わせる。
 * どちらでも同じ形の結果を返すため、画面側は実行環境を意識しない。
 *
 * コメント本体（IRCのWebSocket）は、どちらの版でも画面側が直接つなぐ。
 * ここで扱うのはチャンネル情報・過去コメント・外部エモート表の取得だけ。
 *
 * 用語ガイド:
 *   GraphQL : TwitchのWeb版が使っている問い合わせ方式。
 *             チャンネル情報（配信中か・視聴者数・フォロワー数など）を引く。
 *   CORS    : ブラウザが、別のサイトの応答をJavaScriptから読めるか
 *             決める仕組み。ここで使う窓口はすべて許可ヘッダーを返すため、
 *             Web版から直接読める（2026-12-28に実測）。
 */

(function () {
  const { normalizeChannelInfo, parseRecentMessages, buildEmoteTable } =
    window.TwitchViewerLogic;
  const tauriInvoke =
    window.__TAURI__ && window.__TAURI__.core
      ? window.__TAURI__.core.invoke
      : null;

  // チャンネル情報の問い合わせ文。Rust側（lib.rs）と同じものを使うこと。
  const channelInfoQuery =
    'query($login:String!){user(login:$login){id login displayName ' +
    'profileImageURL(width:70) followers{totalCount} ' +
    'stream{id viewersCount createdAt}}}';
  // TwitchのWeb版が名乗るClient-Id（GraphQLの問い合わせに必要）。
  const twitchWebClientId = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
  const recentMessagesLimit = 100;

  /**
   * 外部エモート表の取得先一覧を作る。
   * Rust側（lib.rs）のfetch_emote_tableと同じ並び・同じURLにすること。
   *
   * @param {string} channelId チャンネルの数値ID
   * @returns {Array<{key: string, url: string}>} 取得先の並び
   */
  function emoteTableSources(channelId) {
    const encodedChannelId = encodeURIComponent(channelId);
    return [
      { key: 'sevenTvGlobal', url: 'https://7tv.io/v3/emote-sets/global' },
      {
        key: 'sevenTvChannel',
        url: `https://7tv.io/v3/users/twitch/${encodedChannelId}`,
      },
      {
        key: 'bttvGlobal',
        url: 'https://api.betterttv.net/3/cached/emotes/global',
      },
      {
        key: 'bttvChannel',
        url: `https://api.betterttv.net/3/cached/users/twitch/${encodedChannelId}`,
      },
      { key: 'ffzGlobal', url: 'https://api.frankerfacez.com/v1/set/global' },
      {
        key: 'ffzRoom',
        url: `https://api.frankerfacez.com/v1/room/id/${encodedChannelId}`,
      },
    ];
  }

  if (tauriInvoke) {
    // exe版（Tauri）: HTTPの問い合わせはRust側で行う。
    window.twitchViewer = {
      isWebVersion: false,
      resolveChannel: async (login) => {
        const rawUser = await tauriInvoke('resolve_channel', { login });
        const channel = normalizeChannelInfo(rawUser);
        if (!channel) {
          throw new Error('チャンネルが見つからなかった');
        }
        return channel;
      },
      fetchRecentMessages: async (login) =>
        parseRecentMessages(
          await tauriInvoke('fetch_recent_messages', { login }),
        ),
      fetchEmoteTable: async (channelId) => {
        const rawResponses = await tauriInvoke('fetch_emote_table', {
          channelId,
        });
        const responsesByKey = {};
        emoteTableSources(channelId).forEach((source, index) => {
          responsesByKey[source.key] = rawResponses[index] || null;
        });
        return buildEmoteTable(responsesByKey);
      },
      setAlwaysOnTop: (shouldStayOnTop) =>
        tauriInvoke('set_always_on_top', { shouldStayOnTop }),
      // 枠ありのウィンドウはWindowsで影を消せないため、影を消すには
      // 枠ごと消す（decorationsを切る）必要がある。
      setWindowFrame: async (shouldShowFrame) => {
        const currentWindow = window.__TAURI__.window.getCurrentWindow();
        await currentWindow.setDecorations(shouldShowFrame);
        await currentWindow.setShadow(shouldShowFrame);
      },
      startWindowDrag: () =>
        window.__TAURI__.window.getCurrentWindow().startDragging(),
      closeWindow: () =>
        window.__TAURI__.window.getCurrentWindow().close(),
      openTwitchChannel: (login) =>
        tauriInvoke('open_twitch_channel', { login }),
      openExternalUrl: (url) => tauriInvoke('open_external_url', { url }),
      resetWindowState: async () => {
        const currentWindow = window.__TAURI__.window.getCurrentWindow();
        await currentWindow.setSize(
          new window.__TAURI__.window.LogicalSize(480, 820),
        );
        await currentWindow.center();
      },
    };
    return;
  }

  // Web版（GitHub Pages）: ブラウザから各サービスへ直接問い合わせる。

  /**
   * JSON窓口へ問い合わせる共通処理。失敗したらnullを返す版。
   * エモート表のように、取れなくても表示を続けられるものに使う。
   *
   * @param {string} url 問い合わせ先
   * @returns {Promise<object|null>} 応答。失敗したらnull
   */
  async function fetchJsonOrNull(url) {
    try {
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        credentials: 'omit',
        signal:
          typeof AbortSignal !== 'undefined' && AbortSignal.timeout
            ? AbortSignal.timeout(10000)
            : undefined,
      });
      if (!response.ok) {
        return null;
      }
      return await response.json();
    } catch {
      return null;
    }
  }

  window.twitchViewer = {
    isWebVersion: true,
    resolveChannel: async (login) => {
      let response;
      try {
        response = await fetch('https://gql.twitch.tv/gql', {
          method: 'POST',
          headers: {
            'Client-Id': twitchWebClientId,
            'Content-Type': 'application/json',
          },
          credentials: 'omit',
          body: JSON.stringify({
            query: channelInfoQuery,
            variables: { login },
          }),
        });
      } catch (error) {
        throw new Error(`Twitchへの問い合わせが失敗した: ${error.message}`);
      }
      if (!response.ok) {
        throw new Error(
          `Twitchへの問い合わせが失敗した（HTTP ${response.status}）`,
        );
      }
      const result = await response.json();
      const channel = normalizeChannelInfo(
        result && result.data ? result.data.user : null,
      );
      if (!channel) {
        throw new Error('チャンネルが見つからなかった');
      }
      return channel;
    },
    fetchRecentMessages: async (login) => {
      const result = await fetchJsonOrNull(
        'https://recent-messages.robotty.de/api/v2/recent-messages/' +
          `${encodeURIComponent(login)}?limit=${recentMessagesLimit}`,
      );
      return parseRecentMessages(result ? result.messages : null);
    },
    fetchEmoteTable: async (channelId) => {
      const sources = emoteTableSources(channelId);
      const rawResponses = await Promise.all(
        sources.map((source) => fetchJsonOrNull(source.url)),
      );
      const responsesByKey = {};
      sources.forEach((source, index) => {
        responsesByKey[source.key] = rawResponses[index];
      });
      return buildEmoteTable(responsesByKey);
    },
    // ブラウザではウィンドウを最前面に固定できない。
    setAlwaysOnTop: () => {},
    // ブラウザではウィンドウの枠も消せない。
    setWindowFrame: async () => {},
    startWindowDrag: () => {},
    closeWindow: () => {},
    openTwitchChannel: (login) => {
      window.open(
        `https://www.twitch.tv/${encodeURIComponent(login)}`,
        '_blank',
        'noopener,noreferrer',
      );
    },
    openExternalUrl: (url) => {
      if (url.startsWith('https://') || url.startsWith('http://')) {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    },
    // ブラウザではウィンドウの大きさと位置を戻せない。
    resetWindowState: async () => {},
  };
})();
