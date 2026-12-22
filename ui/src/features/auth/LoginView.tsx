// Login screen. Pure + state-driven: selects the auth slice and dispatches the
// Login command. No knowledge of OAuth, tokens, or networking: that lives behind
// the backend's AuthPort.

import { useEffect, useRef, useState } from "react";
import { ipc } from "../../ipc/client";
import { useAppStore } from "../../store/store";
import { BrandMark } from "../../design-system/BrandMark";
import "./auth.css";
import { Button } from "../../design-system/Button";
import { Icon } from "../../design-system/Icon";
import { StatusNotice } from "../../design-system/StatusNotice";
import { ACCOUNT_LINKS, openExternalUrl, openHttpsUrl } from "../../shared/externalLinks";
import { plainError } from "../../shared/plainError";
import { gameAppNeedsSetup, gameAppStateKey, useGameAppStatus } from "../../shared/gameApp";
import { runsOnAndroid } from "../../shared/platform";
import { useTranslation } from "../../i18n/useTranslation";

/**
 * The two things this screen starts that can come back as a failure. Both are
 * reported as a failed login (see `AuthCommand::LaunchOfflineGame`), so which
 * one failed is only known here, from which button was pressed.
 */
type Attempt = "login" | "offlineGame";

function AccountLink({ href, children }: { href: string; children: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      onClick={(event) => {
        event.preventDefault();
        void openExternalUrl(href);
      }}
    >
      {children}
    </a>
  );
}

/**
 * The address the browser sign-in waits on, for when no browser appears: a
 * launcher that fails quietly or a system with no default browser. Opened by
 * hand in any browser on this machine, it ends at the same loopback listener
 * and the sign-in completes as usual. The field holds the whole link, so it
 * can still be selected and copied by hand where the webview refuses the
 * clipboard.
 */
function SignInLink({ url }: { url: string }) {
  const { t } = useTranslation();
  const field = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const selectLink = () => {
    field.current?.focus();
    field.current?.select();
  };
  const copy = () => {
    const clipboard = navigator.clipboard;
    if (!clipboard) {
      selectLink();
      return;
    }
    clipboard.writeText(url).then(() => setCopied(true), selectLink);
  };
  return (
    <div className="login-link">
      <p className="login-link-label">{t("auth.noBrowser")}</p>
      <div className="login-link-row">
        <input
          ref={field}
          className="login-link-field"
          readOnly
          value={url}
          aria-label={t("auth.linkLabel")}
          spellCheck={false}
          onFocus={(event) => event.currentTarget.select()}
        />
        <Button className="login-link-copy" onClick={copy}>
          <Icon name={copied ? "check" : "copy"} size={14} /> {copied ? t("auth.linkCopied") : t("auth.copyLink")}
        </Button>
      </div>
    </div>
  );
}

export function LoginView() {
  const { t } = useTranslation();
  const auth = useAppStore((s) => s.state.auth);
  const generalPreferences = useAppStore((s) => s.state.settings.general);
  // Whether this process was built with the offline development ports. The
  // credential-free login only produces a working session there; see
  // `SessionState::offline_auth`.
  const offlineAuth = useAppStore((s) => s.state.session.offlineAuth);
  // FAF's copy of the game, which Play offline starts. It only exists once
  // the client has set it up, and signed out it cannot, so a fresh machine
  // is told how before the click rather than after it. `checked` keeps the
  // note from flashing up before the first look at the disk.
  // On Android the game is an engine app instead, which the player installs
  // and chooses in Settings.
  const gameApp = useGameAppStatus();
  const android = runsOnAndroid();
  const gameMissing = useAppStore(
    (s) => !android && s.state.install.checked && !s.state.install.gameReady,
  );
  const gamePending = useAppStore((s) => s.state.install.gamePending);
  // On Android the backend has no way to the system's browser (#855), so the
  // page opens the sign-in address through the app's own opener, once per
  // attempt: every attempt offers a new address. The link stays on screen
  // for when nothing comes up.
  const signInLink = auth.signInLink;
  useEffect(() => {
    if (!android || !signInLink) return;
    openHttpsUrl(signInLink).catch(() => undefined);
  }, [android, signInLink]);
  const [remember, setRemember] = useState(generalPreferences.autoLogin ?? true);
  // What was pressed last, so Retry beside a failure does that again rather
  // than always signing in: "Forged Alliance is already running" answered the
  // offline game, and a retry that opened the browser would answer nothing.
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const busy = auth.status === "loggingIn";

  const login = () => {
    setAttempt("login");
    if (remember !== (generalPreferences.autoLogin ?? true)) {
      ipc.send({
        kind: "Settings",
        command: {
          type: "patchGeneral",
          payload: { patch: { autoLogin: remember } },
        },
      });
    }
    ipc.send({ kind: "Auth", command: { type: "login", payload: { remember } } });
  };
  const cancelLogin = () => ipc.send({ kind: "Auth", command: { type: "cancelLogin" } });
  const playOffline = () => ipc.send({ kind: "Auth", command: { type: "playOffline" } });
  // The game itself, into its own menu, as the Java client's button does
  // (#397). Opening this client offline is the archive button beside it.
  const launchOfflineGame = () => {
    setAttempt("offlineGame");
    ipc.send({ kind: "Auth", command: { type: "launchOfflineGame" } });
  };
  const retry = attempt === "login" ? login : attempt === "offlineGame" ? launchOfflineGame : null;
  // The archive is the reason the offline session exists, so it gets its own
  // way in rather than being a tab you find once you are inside. The tab is
  // chosen before the session opens, so the shell lands on the replays
  // whatever the last signed-in session happened to leave selected.
  const openLocalReplays = () => {
    ipc.send({ kind: "Nav", command: { type: "select", payload: { tab: "replays" } } });
    playOffline();
  };
  const loginTest = () => ipc.send({ kind: "Auth", command: { type: "loginTest" } });

  return (
    <main className="centered login-screen">
      <div className="entry-card surface-panel login-card">
        <div className="entry-brand"><BrandMark size={68} /></div>
        <div className="entry-heading">
          <h1>{t("auth.welcome")}</h1>
        </div>

        {busy ? (
          <div className="login-in-progress">
            <Button className="login-button" variant="primary" disabled>
              {t("auth.signingIn")}
            </Button>
            <Button className="login-cancel-button" variant="ghost" onClick={cancelLogin}>
              {t("auth.cancel")}
            </Button>
            {auth.signInLink && <SignInLink url={auth.signInLink} />}
          </div>
        ) : (
          <Button className="login-button" variant="primary" onClick={login}>
            {t("auth.login")}
          </Button>
        )}
        <p className="login-hint">{t("auth.hint")}</p>

        <label className="login-remember">
          <input
            type="checkbox"
            checked={remember}
            onChange={(event) => {
              const checked = event.target.checked;
              setRemember(checked);
              ipc.send({
                kind: "Settings",
                command: {
                  type: "patchGeneral",
                  payload: { patch: { autoLogin: checked } },
                },
              });
            }}
          />
          <span>{t("auth.staySignedIn")}</span>
        </label>

        {/* Everything the client can do without FAF: skirmish against AI, and
            the replays and settings on this disk. Offered next to sign-in under
            a clear account-free divider rather than behind a failed login, with
            extra context kept on hover so the card stays scannable. */}
        <div className="login-divider">
          <span>{t("auth.noAccountNeeded")}</span>
        </div>
        <div className="login-offline-row">
          <Button
            className="login-offline-button"
            onClick={launchOfflineGame}
            disabled={busy}
            title={t("auth.playOfflineTooltip")}
          >
            <Icon name="play" size={15} /> {t("auth.playOffline")}
          </Button>
          <Button
            className="login-offline-button"
            onClick={openLocalReplays}
            disabled={busy}
            title={t("auth.localReplaysTooltip")}
          >
            <Icon name="replays" size={15} /> {t("auth.localReplays")}
          </Button>
        </div>
        {/* The button stays: the install may have arrived since the last
            look, and the click checks again and says why if not. */}
        {gameMissing && (
          <StatusNotice tone="info" className="login-offline-setup">
            {t(gamePending ? "auth.offlineSetupPending" : "auth.offlineSetupMissing")}
          </StatusNotice>
        )}
        {gameApp && gameAppNeedsSetup(gameApp.state) && (
          <StatusNotice tone="info" className="login-offline-setup">
            {t(gameAppStateKey(gameApp.state))} {t("gameApp.installHint")}
          </StatusNotice>
        )}

        {/* In a sentence a player can act on. The reason as it was sent
            ("Token request failed: error sending request for url (...)") is
            kept on hover, for whoever reads a bug report, and behind a tap,
            where there is no hover (#856): which step failed, and why. */}
        {auth.status === "failed" && auth.error && (
          <>
            <StatusNotice
              tone="error"
              className="login-error"
              action={retry ? { label: t("common.retry"), onClick: retry } : undefined}
              detail={auth.error}
            >
              {plainError(auth.error)}
            </StatusNotice>
            <details className="login-error-detail">
              <summary>{t("auth.errorDetail")}</summary>
              <code>{auth.error}</code>
            </details>
          </>
        )}

        <nav className="login-account-links" aria-label={t("auth.helpNav")}>
          <AccountLink href={ACCOUNT_LINKS.create}>{t("auth.createAccount")}</AccountLink>
          <AccountLink href={ACCOUNT_LINKS.recover}>{t("auth.forgotPassword")}</AccountLink>
          <AccountLink href={ACCOUNT_LINKS.support}>{t("auth.support")}</AccountLink>
        </nav>

        {/* Development builds only. Against real ports this fabricates a player
            the server has never heard of, with no token behind it, so every
            request afterwards fails in a way that looks like a broken client. */}
        {offlineAuth && (
          <div className="login-dev">
            <span className="login-dev-tag">{t("auth.devBuild")}</span>
            <Button className="login-test-button" onClick={loginTest} disabled={busy}>
              {t("auth.enterTestMode")}
            </Button>
            <p>{t("auth.devHint")}</p>
          </div>
        )}
      </div>
    </main>
  );
}
