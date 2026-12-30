import { useState } from "react";
import { Loader2, Mail, X } from "lucide-react";

import api from "../services/api";

/* Email one customer — sent from the workspace's connected mailbox
   (Integrations) or the default ReadyTech sender. */
export default function EmailCustomerButton({ customer }) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ subject: "", message: "" });
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState(null); // { ok, text }

  const send = async (e) => {
    e.preventDefault();
    setSending(true);
    setResult(null);
    try {
      const res = await api.post(`/email/customers/${customer._id || customer.id}`, form);
      const d = res.data?.data;
      setResult({ ok: true, text: `${res.data?.message}${d?.from ? ` from ${d.from}` : ""}` });
      setForm({ subject: "", message: "" });
    } catch (err) {
      setResult({ ok: false, text: err.response?.data?.message || "Failed to send email" });
    } finally {
      setSending(false);
    }
  };

  const input = "w-full rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-sm text-gray-100 outline-none focus:border-cyan-400/40";

  return (
    <>
      <button
        type="button"
        title={customer.email ? "Email" : "No email address"}
        disabled={!customer.email}
        onClick={() => { setOpen(true); setResult(null); }}
        className="flex h-9 w-9 items-center justify-center rounded-lg text-gray-600 transition hover:bg-cyan-400/[0.08] hover:text-cyan-300 disabled:opacity-30"
      >
        <Mail size={15} />
      </button>

      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 text-left">
          <form onSubmit={send} className="w-full max-w-lg space-y-3 rounded-2xl border border-white/10 bg-[#0b0f16] p-5">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-white">Email {customer.name || customer.email}</h3>
              <button type="button" onClick={() => setOpen(false)} className="text-gray-400 hover:text-white"><X size={16} /></button>
            </div>
            <p className="text-xs text-gray-500">To: {customer.email}</p>
            <input required maxLength={200} placeholder="Subject" value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })} className={input} />
            <textarea required rows={6} placeholder="Message" value={form.message} onChange={(e) => setForm({ ...form, message: e.target.value })} className={input} />
            {result && <p className={`text-sm ${result.ok ? "text-emerald-300" : "text-red-300"}`}>{result.text}</p>}
            <button disabled={sending} className="flex items-center gap-2 rounded-xl bg-cyan-500 px-4 py-2 text-sm font-semibold text-black disabled:opacity-50">
              {sending && <Loader2 size={14} className="animate-spin" />} Send
            </button>
          </form>
        </div>
      )}
    </>
  );
}
