const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const test = require("node:test");

const email = "test.worker@example.test";

// Preload only in the isolated server. Exercise the real login state, callback,
// cookie and session store without loading the Google SDK or contacting Google.
if (process.env.INDUS_MOCK_OAUTH === "1" && process.env.INDUS_URE_TEST_MODE === "true") {
  class OAuth2 {
    generateAuthUrl({ state }) { return "https://oauth.invalid/?" + new URLSearchParams({ state }); }
    async getToken(code) { return { tokens: { code } }; }
    setCredentials(tokens) { this.code = tokens.code; }
  }
  const google = {
    auth: { OAuth2 },
    oauth2({ auth }) {
      const verified_email = { valid: true, invalid: false, string: "true" }[auth.code];
      return { userinfo: { get: async () => ({ data: { email: email.toUpperCase(), verified_email } }) } };
    }
  };
  const id = require.resolve("googleapis");
  require.cache[id] = { id, filename: id, loaded: true, exports: { google } };
} else {
  test("Google sign-in is verified per session and bound to the current account email", async t => {
    const { spawn } = childProcess;
    const hook = t.mock.method(childProcess, "spawn", (command, args, options) => {
      assert.deepEqual(args, ["outputs/server.js"]);
      return spawn(command, ["--require", __filename, ...args], {
        ...options,
        env: { ...options.env, INDUS_MOCK_OAUTH: "1", GOOGLE_CLIENT_ID: "mock", GOOGLE_CLIENT_SECRET: "mock" }
      });
    });
    const { startIsolatedTestApp, TEST_PASSWORD } = require("./e2e/test-app.cjs");
    const app = await startIsolatedTestApp();
    hook.mock.restore();
    t.after(() => app.stop());

    async function request(path, { method = "GET", headers, body, status = 200 } = {}) {
      const response = await fetch(app.baseUrl + path, {
        method, redirect: "manual", headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body)
      });
      assert.equal(response.status, status, path.split("?")[0]);
      return response;
    }
    function cookie(response) {
      return response.headers.get("set-cookie").split(";")[0];
    }
    async function googleLogin(code) {
      const { url } = await (await request("/api/auth/google-url")).json();
      const state = new URL(url).searchParams.get("state");
      assert.ok(state);
      return cookie(await request("/api/google/callback?" + new URLSearchParams({ state, code }), { status: 303 }));
    }
    async function checkSession(Cookie, expected) {
      for (const path of ["/api/me", "/api/bootstrap", "/api/bootstrap?initial=1", "/api/quick-create?mode=task"]) {
        const data = await (await request(path, { headers: { Cookie } })).json();
        assert.equal(data.googleSignedIn, expected, path);
        assert.equal(Object.hasOwn(data, "googleLoginEmail"), false, path);
      }
    }

    const login = await request("/api/test-login", {
      method: "POST", body: { userId: "bojan", password: TEST_PASSWORD }
    });
    const headers = { Cookie: cookie(login), "X-CSRF-Token": (await login.json()).csrfToken };
    const updateEmail = address => request("/api/workers/ibro", {
      method: "PUT", headers, body: { name: "Test", email: address }
    });
    await updateEmail(email);
    const verified = await googleLogin("valid");
    await checkSession(verified, true);
    for (const code of ["invalid", "string", "missing"]) await checkSession(await googleLogin(code), false);
    const forged = await request("/api/test-login", {
      method: "POST", body: {
        userId: "ibro", password: TEST_PASSWORD, googleSignedIn: true, authMethod: "google", googleLoginEmail: email
      }
    });
    await checkSession(cookie(forged), false);
    await checkSession(verified, true);
    await updateEmail("changed@example.test");
    await checkSession(verified, false);
  });
}
