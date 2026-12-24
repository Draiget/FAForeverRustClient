import type {
  Tab,
  WeekStart,
  GeneralPreferencesPatch,
  EventsPreferencesPatch,
  FilterMemory,
  NavigationBackKey,
  NavigationPreferences,
} from "../../ipc/bindings";
import { Button } from "../../design-system/Button";
import { ipc } from "../../ipc/client";
import { useAppStore } from "../../store/store";
import { SettingRow, SettingsGroup, SettingsSwitch } from "./SettingControls";
import { LOCALES, LOCALE_KEYS, type Locale } from "../../i18n";
import { useTranslation } from "../../i18n/useTranslation";
import { RegionChoice } from "../../shared/components/RegionChoice";
import { TABS } from "../nav/tabs";
import { filterMemoryChanged } from "../../shared/filterMemory";
import { resolveNavigation } from "../nav/useNavigationInput";

const FILTER_MEMORY: FilterMemory[] = ["never", "session", "restart"];

// Start pages are the tabs a session can open on. The labels come from the tab
// registry so this list cannot drift out of step with the tab bar's wording.
const START_PAGES: Tab[] = [
  "news",
  "chat",
  "play",
  "replays",
  "maps",
  "mods",
  "leaderboard",
  "tournaments",
  "events",
  "training",
];

const save = (patch: GeneralPreferencesPatch) =>
  ipc.send({ kind: "Settings", command: { type: "patchGeneral", payload: { patch } } });

/**
 * The calendar's two preferences.
 *
 * Here rather than in a section of their own: one is a week start and the other
 * is a list somebody manages from the Events tab, and a section holding two
 * rows would be another tab to look through for them.
 */
const saveEvents = (patch: EventsPreferencesPatch) =>
  ipc.send({ kind: "Settings", command: { type: "patchEvents", payload: { patch } } });

const BACK_KEYS: NavigationBackKey[] = ["escape", "backspace", "none"];

export function GeneralSettingsSection() {
  const preferences = useAppStore((state) => state.state.settings.general);
  // Saved whole: the group is one value in the patch (issue 840).
  const navigation = resolveNavigation(preferences.navigation);
  const saveNavigation = (change: Partial<NavigationPreferences>) =>
    void save({ navigation: { ...navigation, ...change } });
  const events = useAppStore((state) => state.state.settings.events);
  const { t, locale, setLocale } = useTranslation();

  return (
    <SettingsGroup>
      <SettingRow label={t("region.label")} hint={t("region.hint")}>
        <RegionChoice />
      </SettingRow>
      <SettingRow label={t("settings.general.startPage.label")}>
        <select
          className="settings-select"
          value={preferences.startPage}
          onChange={(event) => void save({ startPage: event.target.value as Tab })}
          aria-label={t("settings.general.startPage.label")}
        >
          {START_PAGES.map((page) => (
            <option key={page} value={page}>{t(TABS[page].label)}</option>
          ))}
        </select>
      </SettingRow>

      <SettingRow label={t("settings.general.autoLogin.label")}>
        <SettingsSwitch
          checked={preferences.autoLogin ?? true}
          onChange={(checked) => void save({ autoLogin: checked })}
          label={t("settings.general.autoLogin.label")}
        />
      </SettingRow>

      {/* What the close button and the tray's Quit do while a game runs:
          hide to the tray and exit after the game, or ask first. */}
      <SettingRow
        label={t("settings.general.keepRunningDuringGame.label")}
        hint={t("settings.general.keepRunningDuringGame.hint")}
      >
        <SettingsSwitch
          checked={preferences.keepRunningDuringGame ?? true}
          onChange={(checked) => void save({ keepRunningDuringGame: checked })}
          label={t("settings.general.keepRunningDuringGame.label")}
        />
      </SettingRow>

      <SettingRow label={t("settings.general.rememberTypedEntries.label")}>
        <SettingsSwitch
          checked={preferences.rememberTypedEntries ?? false}
          onChange={(checked) => void save({ rememberTypedEntries: checked })}
          label={t("settings.general.rememberTypedEntries.label")}
        />
      </SettingRow>

      {/* One answer for every list in the client (#447). */}
      <SettingRow label={t("settings.general.filterMemory.label")} hint={t("settings.general.filterMemory.hint")}>
        <select
          className="settings-select"
          value={preferences.filterMemory ?? "session"}
          onChange={(event) => {
            const next = event.target.value as FilterMemory;
            void save({ filterMemory: next });
            filterMemoryChanged(next);
          }}
          aria-label={t("settings.general.filterMemory.label")}
        >
          {FILTER_MEMORY.map((memory) => (
            <option key={memory} value={memory}>{t(`settings.general.filterMemory.${memory}`)}</option>
          ))}
        </select>
      </SettingRow>

      {/* Back and forward through the client (issue 840). */}
      <SettingRow label={t("settings.general.navigation.mouseButtons.label")} hint={t("settings.general.navigation.mouseButtons.hint")}>
        <SettingsSwitch
          checked={navigation.mouseButtons}
          onChange={(checked) => saveNavigation({ mouseButtons: checked })}
          label={t("settings.general.navigation.mouseButtons.label")}
        />
      </SettingRow>
      <SettingRow label={t("settings.general.navigation.mouseGestures.label")} hint={t("settings.general.navigation.mouseGestures.hint")}>
        <SettingsSwitch
          checked={navigation.mouseGestures}
          onChange={(checked) => saveNavigation({ mouseGestures: checked })}
          label={t("settings.general.navigation.mouseGestures.label")}
        />
      </SettingRow>
      <SettingRow label={t("settings.general.navigation.cycleTabs.label")} hint={t("settings.general.navigation.cycleTabs.hint")}>
        <SettingsSwitch
          checked={navigation.cycleTabs}
          onChange={(checked) => saveNavigation({ cycleTabs: checked })}
          label={t("settings.general.navigation.cycleTabs.label")}
        />
      </SettingRow>
      <SettingRow label={t("settings.general.navigation.backKey.label")} hint={t("settings.general.navigation.backKey.hint")}>
        <select
          className="settings-select"
          value={navigation.backKey}
          onChange={(event) => saveNavigation({ backKey: event.target.value as NavigationBackKey })}
          aria-label={t("settings.general.navigation.backKey.label")}
        >
          {BACK_KEYS.map((key) => (
            <option key={key} value={key}>{t(`settings.general.navigation.backKey.${key}`)}</option>
          ))}
        </select>
      </SettingRow>

      <SettingRow label={t("settings.events.weekStart.label")}>
        <select
          className="settings-select"
          value={events.weekStart}
          onChange={(event) =>
            void saveEvents({ weekStart: event.target.value as WeekStart })
          }
          aria-label={t("settings.events.weekStart.label")}
        >
          <option value="monday">{t("settings.events.weekStart.monday")}</option>
          <option value="sunday">{t("settings.events.weekStart.sunday")}</option>
        </select>
      </SettingRow>

      <SettingRow label={t("settings.events.reminders.label")}>
        {events.reminders.length === 0 ? (
          <span className="muted">{t("settings.events.reminders.none")}</span>
        ) : (
          <div className="settings-diagnostic-actions">
            <span className="muted">
              {t("settings.events.reminders.count", { count: events.reminders.length })}
            </span>
            <Button onClick={() => void saveEvents({ reminders: [] })}>
              {t("settings.events.reminders.clear")}
            </Button>
          </div>
        )}
      </SettingRow>

      {/* Frontend-only for now: the language is read back from localStorage on
          the next start. It moves into the backend Settings slice when the
          backend's own user-facing strings are keyed too. */}
      <SettingRow label={t("settings.general.language.label")}>
        <select
          className="settings-select"
          value={locale}
          onChange={(event) => { setLocale(event.target.value as Locale); }}
          aria-label={t("settings.general.language.label")}
        >
          {LOCALE_KEYS.map((key) => (
            <option key={key} value={key}>{LOCALES[key].name}</option>
          ))}
        </select>
      </SettingRow>
    </SettingsGroup>
  );
}
