/**
 * OAuth の利用者向け画面と Google への橋渡し。
 *
 * Claude からは「この MCP サーバー自身が認可サーバー」に見える。
 * 実際の本人確認は Google に委譲し、得た Google のリフレッシュトークンは
 * 暗号化された props として保管する。Claude 側には渡さない。
 */
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import type { Env, UserProps } from "./env.js";
import {
  buildAuthUrl,
  describeRefreshTokenExpiry,
  exchangeCode,
  fetchUserEmail,
  EMAIL_SCOPE,
  TASKS_SCOPE,
} from "../src/shared/google-oauth.js";

/** Google 往復の間、元の認可リクエストを預けておく KV キーの接頭辞。 */
const STATE_PREFIX = "gtasks:authstate:";
const STATE_TTL_SECONDS = 600;

/**
 * 認可を始めたブラウザに state を覚えさせる Cookie。
 * /callback でこれと URL の state が一致しないと先に進ませない。
 * 第三者が途中まで進めた認可の Google の URL を開かされても、
 * そのブラウザにはこの Cookie がないため、認可が完了しない。
 *
 * __Host- 接頭辞で、Secure・Path=/・Domain なしを強制し、他のサブドメインからの上書きを防ぐ。
 * Google からの戻りはサイトをまたぐトップレベルの GET なので、SameSite=Lax でも送られる。
 */
const STATE_COOKIE = "__Host-gtasks_state";
const STATE_COOKIE_ATTRIBUTES = "Path=/; Secure; HttpOnly; SameSite=Lax";

function html(body: string, status = 200): Response {
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>Google Tasks MCP</title>` +
      `<style>body{font-family:system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1.5rem;line-height:1.7}` +
      `code{background:#f4f4f5;padding:.15em .4em;border-radius:.25em}</style>${body}`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function callbackUrl(request: Request): string {
  return new URL("/callback", request.url).toString();
}

/** Response.redirect はヘッダーを後から足せないため、自前で 302 を組み立てる。 */
function redirect(location: string, setCookie?: string): Response {
  const headers = new Headers({ Location: location });
  if (setCookie) headers.append("Set-Cookie", setCookie);
  return new Response(null, { status: 302, headers });
}

function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return null;
}

/** Google からの復帰（/callback）。利用者を確かめてから認可を完了する。 */
async function handleCallback(request: Request, env: Env, url: URL): Promise<Response> {
  const error = url.searchParams.get("error");
  if (error) {
    return html(`<h1>認証が中断されました</h1><p>Google から <code>${escapeHtml(error)}</code> が返りました。</p>`, 400);
  }

  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (!state || !code) return html("<h1>不正な応答</h1><p>state または code がありません。</p>", 400);

  // 認可を始めたのと同じブラウザから戻ってきたかを確かめる
  if (readCookie(request, STATE_COOKIE) !== state) {
    return html(
      "<h1>認可を始めたブラウザと一致しません</h1>" +
        "<p>この画面は、自分で始めた接続の途中でだけ表示されます。心当たりがなければ、リンクを閉じてください。" +
        "自分で接続している場合は、Claude のコネクタ設定から最初からやり直してください。</p>",
      400,
    );
  }

  const stored = await env.OAUTH_KV.get(STATE_PREFIX + state);
  if (!stored) {
    return html("<h1>セッションが期限切れです</h1><p>時間をおきすぎたか、既に使用済みです。最初からやり直してください。</p>", 400);
  }
  // 使い捨てにして再利用を防ぐ
  await env.OAUTH_KV.delete(STATE_PREFIX + state);
  const authRequest = JSON.parse(stored) as AuthRequest;

  const token = await exchangeCode({
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
    code,
    redirectUri: callbackUrl(request),
  });
  if (!token.refresh_token) {
    return html(
      "<h1>リフレッシュトークンが取得できませんでした</h1>" +
        "<p><a href=\"https://myaccount.google.com/permissions\">Google のアカウント権限</a>から本アプリのアクセスを削除し、もう一度お試しください。</p>",
      400,
    );
  }

  // 利用者を 1 人に限定する。公開エンドポイントなので必須。
  const email = await fetchUserEmail(token.access_token);
  if (email.toLowerCase() !== env.ALLOWED_EMAIL.toLowerCase()) {
    return html(
      `<h1>利用が許可されていません</h1><p><code>${escapeHtml(email)}</code> はこのサーバーの許可アカウントではありません。</p>`,
      403,
    );
  }

  const props: UserProps = { email, googleRefreshToken: token.refresh_token };
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: authRequest,
    userId: email,
    metadata: { label: email },
    scope: authRequest.scope,
    props,
    // 再認可時に古い付与を残さない
    revokeExistingGrants: true,
  });

  // Google が期限付きのトークンを返したときは、Claude に戻る前に一度止めて知らせる。
  // 黙って通すと、数日後に突然 invalid_grant で動かなくなるまで気づけない。
  const expiryWarning = describeRefreshTokenExpiry(token);
  if (expiryWarning) {
    return html(
      "<h1>接続はできましたが、期限付きです</h1>" +
        `<p>${escapeHtml(expiryWarning)}</p>` +
        `<p><a href="${escapeHtml(redirectTo)}">このまま Claude に戻る</a></p>`,
    );
  }
  return redirect(redirectTo);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // ---------- 認可の開始 ----------
    if (url.pathname === "/authorize") {
      const authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      if (!(await env.OAUTH_PROVIDER.lookupClient(authRequest.clientId))) {
        return html("<h1>不明なクライアント</h1><p>登録されていないクライアントからの要求です。</p>", 400);
      }

      // 元の認可リクエストは KV に預け、Google には推測不能な state だけを渡す
      const state = crypto.randomUUID();
      await env.OAUTH_KV.put(STATE_PREFIX + state, JSON.stringify(authRequest), {
        expirationTtl: STATE_TTL_SECONDS,
      });

      return redirect(
        buildAuthUrl({
          clientId: env.GOOGLE_CLIENT_ID,
          redirectUri: callbackUrl(request),
          state,
          scopes: [TASKS_SCOPE, EMAIL_SCOPE],
          loginHint: env.ALLOWED_EMAIL,
        }),
        `${STATE_COOKIE}=${state}; Max-Age=${STATE_TTL_SECONDS}; ${STATE_COOKIE_ATTRIBUTES}`,
      );
    }

    // ---------- Google からの復帰 ----------
    if (url.pathname === "/callback") {
      const response = await handleCallback(request, env, url);
      // 成否にかかわらず state の Cookie は使い捨てにする
      response.headers.append("Set-Cookie", `${STATE_COOKIE}=; Max-Age=0; ${STATE_COOKIE_ATTRIBUTES}`);
      return response;
    }

    // ---------- 案内ページ ----------
    if (url.pathname === "/") {
      return html(
        "<h1>Google Tasks MCP サーバー</h1>" +
          "<p>Claude のカスタムコネクタとして登録して使います。</p>" +
          `<p>MCP エンドポイント: <code>${new URL("/mcp", request.url).toString()}</code></p>` +
          "<p>認可されるのは設定された 1 アカウントのみです。</p>" +
          '<p><a href="/privacy">プライバシーポリシー</a></p>',
      );
    }

    // ---------- プライバシーポリシー ----------
    // OAuth 同意画面を「本番環境」に公開するには、ホームページと
    // プライバシーポリシーの URL を Google に登録する必要がある。
    if (url.pathname === "/privacy") {
      return html(
        "<h1>プライバシーポリシー</h1>" +
          "<p>このサービスは、運営者本人が自分の Google Tasks を Claude から操作するための個人用ツールです。" +
          "設定された 1 つの Google アカウント以外は利用できません。</p>" +
          "<h2>取得する情報</h2>" +
          "<ul>" +
          "<li>Google Tasks のタスクリストとタスク（読み取りと書き込み）</li>" +
          "<li>Google アカウントのメールアドレス（利用者を 1 人に限定するため）</li>" +
          "</ul>" +
          "<h2>使い方</h2>" +
          "<p>Claude からの指示に応じて Google Tasks API を呼び出すためだけに使います。" +
          "取得したタスクの内容は、指示への応答として、利用者が使っている Claude に渡します。</p>" +
          "<h2>保存</h2>" +
          "<p>Google のリフレッシュトークンとメールアドレスを、暗号化して Cloudflare Workers KV に保存します。" +
          "タスクの内容は保存しません。</p>" +
          "<h2>第三者への提供</h2>" +
          "<p>上記の Claude への受け渡しを除き、第三者に提供や販売はしません。広告にも使いません。</p>" +
          "<h2>アクセスの取り消し</h2>" +
          '<p>Claude のコネクタを削除するか、<a href="https://myaccount.google.com/connections">Google アカウントの「サードパーティ製のアプリとサービス」</a>' +
          "からアクセス権を取り消すと、以後は Google Tasks にアクセスできなくなります。</p>" +
          "<h2>Google API サービスのユーザーデータに関するポリシー</h2>" +
          "<p>Google API から受け取った情報の利用と他のアプリへの転送は、" +
          '<a href="https://developers.google.com/terms/api-services-user-data-policy">Google API サービスのユーザーデータに関するポリシー</a>' +
          "（限定使用の要件を含む）に従います。</p>" +
          '<p><a href="https://github.com/Kouta-i5/google-tasks-mcp-server">ソースコード（GitHub）</a></p>',
      );
    }

    return html("<h1>404</h1>", 404);
  },
};
