"use client";
import { useEffect, useId, useRef, useState } from "react";
import {
  cloudConfigured,
  completeEmailLink,
  googleLogin,
  hasEmailLink,
  sendEmailLink,
} from "@/lib/firebase/client";
import {
  fieldErrorAria,
  fieldErrorId,
  FormFieldError,
} from "./form-field-error";
import { LiveRegion } from "./live-region";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validateEmail(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "請輸入 Email 地址。";
  if (!EMAIL_PATTERN.test(trimmed)) return "請輸入有效的 Email 地址。";
  return "";
}

let pendingEmailLinkCompletion: {
  callback: string;
  promise: Promise<void>;
} | null = null;

function completeEmailLinkOnce(email: string) {
  const callback = `${location.href}\u0000${email}`;
  if (pendingEmailLinkCompletion?.callback === callback)
    return pendingEmailLinkCompletion.promise;

  const promise = completeEmailLink(email).finally(() => {
    if (pendingEmailLinkCompletion?.promise === promise)
      pendingEmailLinkCompletion = null;
  });
  pendingEmailLinkCompletion = { callback, promise };
  return promise;
}

export function Account({
  onDone,
  suppressStoredEmail = false,
}: {
  onDone: () => void;
  suppressStoredEmail?: boolean;
}) {
  const emailId = useId();
  const emailInputRef = useRef<HTMLInputElement | null>(null);
  const [email, setEmail] = useState("");
  const [emailError, setEmailError] = useState("");
  const [link, setLink] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [retryAt, setRetryAt] = useState(0);
  const [now, setNow] = useState(0);
  const completing = useRef(false);
  const done = useRef(onDone);
  const suppressStoredEmailOnMount = useRef(suppressStoredEmail);
  useEffect(() => {
    done.current = onDone;
  }, [onDone]);
  useEffect(() => {
    // Browser-only URL/storage hydration must happen after mounting.
    const isEmailLink = hasEmailLink();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLink(isEmailLink);
    const address = localStorage.getItem("kcalcue-login-email") ?? "";
    setEmail(isEmailLink || !suppressStoredEmailOnMount.current ? address : "");
    if (isEmailLink && address && !completing.current) {
      completing.current = true;
      setBusy(true);
      void completeEmailLinkOnce(address)
        .then(() => done.current())
        .catch(() => {
          setStatusMessage("");
          setErrorMessage("登入連結無效或已過期，請重新寄送。");
        })
        .finally(() => setBusy(false));
    }
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  async function submit() {
    if (busy) return;
    const nextEmailError = validateEmail(email);
    if (nextEmailError) {
      setEmailError(nextEmailError);
      emailInputRef.current?.focus();
      return;
    }
    setEmailError("");
    setStatusMessage("");
    setErrorMessage("");
    setBusy(true);
    try {
      if (link) {
        await completeEmailLinkOnce(email.trim());
        onDone();
      } else {
        if (Date.now() < retryAt) return;
        await sendEmailLink(email.trim());
        setRetryAt(Date.now() + 60_000);
        setErrorMessage("");
        setStatusMessage(
          "已寄出登入連結，請查看收件箱及垃圾郵件。請在這個裝置開啟連結；跨裝置時需再次輸入 Email。PWA 草稿會保留在原來的瀏覽器／App。"
        );
      }
    } catch {
      setStatusMessage("");
      setErrorMessage(
        link
          ? "Email 或登入連結不正確，或連結已過期。可重新寄送。"
          : "未能寄出登入連結，請檢查 Email、網絡及稍後再試。"
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="journal-card account-form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <h2>登入你的記錄</h2>
      <p>
        {link
          ? "確認接收登入連結的 Email。"
          : "以 Email 登入連結或 Google 登入。試用資料權限由管理員開通。"}
      </p>
      <div className="account-field">
        <label htmlFor={emailId}>Email</label>
        <input
          ref={emailInputRef}
          id={emailId}
          type="email"
          autoComplete="email"
          required
          value={email}
          disabled={busy}
          {...fieldErrorAria(emailId, emailError)}
          onChange={(event) => {
            const next = event.target.value;
            setEmail(next);
            if (emailError && !validateEmail(next)) {
              setEmailError("");
            }
          }}
          onBlur={(event) => {
            setEmailError(validateEmail(event.target.value));
          }}
        />
        <FormFieldError id={fieldErrorId(emailId)} message={emailError} />
      </div>
      <button
        className="button button-primary"
        disabled={busy || !cloudConfigured() || (!link && now < retryAt)}
      >
        {busy
          ? "處理中…"
          : link
            ? "完成 Email 登入"
            : now < retryAt
              ? `稍後重寄（${Math.ceil((retryAt - now) / 1000)}秒）`
              : "寄出登入連結"}
      </button>
      {link && (
        <button
          type="button"
          className="button button-secondary"
          disabled={busy}
          onClick={() => {
            history.replaceState(null, "", "/");
            setLink(false);
          }}
        >
          重新寄送登入連結
        </button>
      )}
      <button
        type="button"
        className="button button-secondary"
        disabled={busy || !cloudConfigured()}
        onClick={() => {
          setStatusMessage("");
          setErrorMessage("");
          setBusy(true);
          void googleLogin()
            .then(onDone)
            .catch(() => {
              setStatusMessage("");
              setErrorMessage(
                "Google 登入未完成，請允許彈出視窗後重試，或使用 Email 登入連結。"
              );
            })
            .finally(() => setBusy(false));
        }}
      >
        使用 Google 登入
      </button>
      <LiveRegion politeness="polite" as="p" className="account-status">
        {statusMessage}
      </LiveRegion>
      <LiveRegion politeness="assertive" as="p" className="account-error">
        {errorMessage}
      </LiveRegion>
    </form>
  );
}
