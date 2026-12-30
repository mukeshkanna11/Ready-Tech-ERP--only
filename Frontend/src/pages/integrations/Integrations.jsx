import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Mail } from "lucide-react";

import api from "../../services/api";

/* =========================================================
   INTEGRATIONS — this workspace's own Gmail / Microsoft 365
   mailbox (OAuth). Used for customer emails; without it the
   default ReadyTech sender (Resend) is used.
========================================================= */
const card = "space-y-3 rounded-2xl border border-white/[0.07] bg-white/[0.02] p-5 text-sm";

export default function Integrations() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [data, setData] = useState(null);
  const [state, setState] = useState("loading"); // loading | ready | error
  const [busy, setBusy] = useState(null);
  // { ok, text } — initialised from the OAuth redirect result, if any
  const [notice, setNotice] = useState(() => {
    const connected = searchParams.get("connected");
    if (!connected) return null;
    return connected === "1"
      ? { ok: true, text: `Connected ${searchParams.get("email") || "email account"}` }
      : { ok: false, text: searchParams.get("message") || "Email connection failed" };
  });

  const load = useCallback(() => {
    api
      .get("/email/status")
      .then((res) => {
        setData(res.data?.data);
        setState("ready");
      })
      .catch(() => setState("error"));
  }, []);

  useEffect(load, [load]);

  /* Drop the OAuth result from the URL once shown */
  useEffect(() => {
    if (searchParams.get("connected")) setSearchParams({}, { replace: true });
  }, [searchParams, setSearchParams]);

  const run = async (key, fn) => {
    if (busy) return;
    setBusy(key);
    setNotice(null);
    try {
      await fn();
    } catch (err) {
      setNotice({ ok: false, text: err.response?.data?.message || "Something went wrong. Please try again." });
    } finally {
      setBusy(null);
    }
  };

  const conn = data?.connection;
  const admin = data?.canManage;

  const connect = (provider) =>
    run(provider, async () => {
      const res = await api.get(`/email/oauth/${provider}/url`);
      window.location.href = res.data.data.url;
    });

  const disconnect = () => {
    if (!window.confirm(`Disconnect ${conn.email}? Emails will be sent via the default ReadyTech sender instead.`)) return;
    run("disconnect", async () => {
      const res = await api.post("/email/disconnect");
      const revokeUrl = res.data?.data?.revokeUrl;
      setNotice({ ok: true, text: revokeUrl ? `Disconnected. To fully remove access, also revoke ReadyTech at ${revokeUrl}` : "Email account disconnected" });
      load();
    });
  };

  const test = () =>
    run("test", async () => {
      const res = await api.post("/email/test");
      setNotice({ ok: true, text: res.data?.message || "Test email sent" });
      load();
    });

  return (
    <div className="space-y-6 text-gray-200">
      <div className={card}>
        <h1 className="text-xl font-bold text-white">Integrations</h1>
        <p className="text-gray-400">
          Connect this workspace's own Gmail or Microsoft 365 mailbox. Customer emails are sent from it.
        </p>
      </div>

      {notice && (
        <p className={`rounded-xl px-4 py-3 text-sm ${notice.ok ? "bg-emerald-400/10 text-emerald-300" : "bg-red-400/10 text-red-300"}`}>
          {notice.text}
        </p>
      )}

      {state === "loading" && <p className="text-sm text-gray-400">Loading integrations…</p>}
      {state === "error" && (
        <p className="text-sm text-red-300">
          Couldn't load integration status.{" "}
          <button onClick={() => { setState("loading"); load(); }} className="font-semibold underline">Retry</button>
        </p>
      )}

      {state === "ready" && (
        <div className="grid gap-4 md:grid-cols-2">
          {data.providers.map((p) => {
            const mine = conn?.provider === p.id ? conn : null;
            return (
              <div key={p.id} className={card}>
                <div className="flex items-center justify-between gap-2">
                  <h2 className="font-semibold text-white">{p.name}</h2>
                  {mine && (
                    <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${mine.status === "connected" ? "bg-emerald-400/10 text-emerald-300" : "bg-red-400/10 text-red-300"}`}>
                      {mine.status === "connected" ? "Connected" : "Reconnect required"}
                    </span>
                  )}
                </div>

                {mine && (
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 font-semibold text-white">
                      <Mail size={16} /> {mine.email}
                    </div>
                    <p className="text-xs text-gray-500">
                      Connected {new Date(mine.connectedAt).toLocaleString()}
                      {mine.lastUsedAt ? ` · last used ${new Date(mine.lastUsedAt).toLocaleString()}` : ""}
                    </p>
                    {mine.status !== "connected" && <p className="text-red-300">{mine.lastError}</p>}
                  </div>
                )}

                {!p.available ? (
                  <p className="rounded-xl bg-white/[0.03] p-3 text-gray-400">
                    Not available yet — ReadyTech is finishing a one-time setup.
                    {admin && p.setupStatus && <span className="mt-1 block text-xs">Setup status: {p.setupStatus}</span>}
                  </p>
                ) : !admin ? (
                  !mine && <p className="text-gray-500">Only workspace admins can connect an email account.</p>
                ) : mine ? (
                  <div className="flex flex-wrap gap-4 pt-1">
                    {mine.status === "connected" ? (
                      <button disabled={!!busy} onClick={test} className="font-semibold text-cyan-300 disabled:opacity-50">
                        {busy === "test" ? "Sending…" : "Test Email"}
                      </button>
                    ) : (
                      <button disabled={!!busy} onClick={() => connect(p.id)} className="font-semibold text-cyan-300 disabled:opacity-50">
                        {busy === p.id ? "Redirecting…" : "Reconnect"}
                      </button>
                    )}
                    <button disabled={!!busy} onClick={disconnect} className="font-semibold text-red-300 disabled:opacity-50">
                      {busy === "disconnect" ? "Disconnecting…" : "Disconnect"}
                    </button>
                  </div>
                ) : (
                  <button
                    disabled={!!busy}
                    onClick={() => connect(p.id)}
                    className="rounded-xl bg-cyan-500 px-4 py-2 font-semibold text-black disabled:opacity-50"
                  >
                    {busy === p.id ? "Redirecting…" : conn ? `Connect (replaces ${conn.email})` : "Connect"}
                  </button>
                )}
                <p className="text-xs text-gray-500">{p.limitations}</p>
              </div>
            );
          })}
        </div>
      )}

      {state === "ready" && !conn && (
        <p className="text-sm text-gray-500">
          Without a connected account, emails are sent from the default ReadyTech sender.
        </p>
      )}
    </div>
  );
}
