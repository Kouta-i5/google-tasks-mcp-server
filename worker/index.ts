/**
 * Cloudflare Workers 版のエントリポイント。
 *
 * OAuthProvider が OAuth 2.1 認可サーバーの一式
 * （/.well-known メタデータ、/authorize、/token、/register）を提供し、
 * 検証を通ったリクエストだけを /mcp のハンドラに渡す。
 */
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import googleHandler from "./google-handler.js";
import mcpHandler from "./mcp-handler.js";

/**
 * 自動登録で受け付けるリダイレクト先。Claude（claude.ai とモバイル）のコールバックだけ。
 * Anthropic の案内では claude.com に移る可能性があるとされているため、両方を許可する。
 * https://support.claude.com/en/articles/11175166-custom-connectors
 *
 * 誰でも任意のリダイレクト先でクライアントを登録できると、細工した /authorize の
 * リンクを利用者に開かせるだけで、認可コードを第三者のサーバーに送らせられてしまう。
 */
const ALLOWED_REDIRECT_URIS = new Set([
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
]);

export default new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: mcpHandler,
  defaultHandler: googleHandler,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  // Claude は動的クライアント登録（DCR）で接続してくるため必須
  clientRegistrationEndpoint: "/register",
  // 登録できるのは、リダイレクト先がすべて Claude のコールバックであるクライアントだけにする。
  // /authorize は登録済みのリダイレクト先と完全一致しか通さないので、ここで絞れば十分。
  clientRegistrationCallback: ({ clientMetadata }) => {
    const uris = clientMetadata.redirect_uris;
    const allowed =
      Array.isArray(uris) &&
      uris.length > 0 &&
      uris.every((uri) => typeof uri === "string" && ALLOWED_REDIRECT_URIS.has(uri));
    if (!allowed) {
      // Claude のコールバック URL が変わってコネクタを追加できなくなったときに、原因を追えるようにする
      console.warn("クライアント登録を拒否しました。redirect_uris:", JSON.stringify(uris));
      return {
        code: "invalid_redirect_uri",
        description: "This server only accepts Claude as a client.",
        status: 400,
      };
    }
  },
  scopesSupported: ["tasks"],
  // ライブラリの既定ではリフレッシュトークンが 30 日、自動登録したクライアントが 90 日で切れる。
  // どちらも使っても延びず、期限が来るたびにコネクタの接続し直しが要る。
  // 利用者は ALLOWED_EMAIL の 1 人に限っているので、undefined を明示して期限をなくす。
  // （プロパティを省略すると既定値になる。undefined を書くことに意味がある）
  refreshTokenTTL: undefined,
  clientRegistrationTTL: undefined,
});
