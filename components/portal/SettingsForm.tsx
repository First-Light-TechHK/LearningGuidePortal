"use client";

import { FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { ConfigProvider, Input, Select } from "antd";
import { PortalProvider } from "./ui/PortalProvider";
import { PortalButton } from "./ui/PortalButton";
import styles from "./settings-form-controls.module.css";
import { countryOptions, isCountryRegionCode, matchesCountryOption, normaliseCountryRegion, type CountryOption } from "@/lib/settingsCountries";
import { getMessages } from "@/lib/i18n/messages";
import { educationalBackgroundFields, type EducationalBackground, type EducationalBackgroundCategory, type EducationalBackgroundField, type ProfileUpdateRequest } from "@/contracts/profile";
import { useProfilePicture } from "./SettingsAvatar";
import { AvatarCropper } from './AvatarCropper';
import { isNameTooLong, isValidAccountName, normaliseName, normalisePastedName } from "@/lib/nameValidation";

type Copy = {
  avatar: string; uploadAvatar: string; removeAvatar: string; nickname: string; email: string; language: string; english: string; chinese: string;
  country: string; countryPlaceholder: string; ageRange: string; agePlaceholder: string; education: string; educationPlaceholder: string;
  educationalBackground: string; educationalBackgroundField: string; educationalBackgroundPlaceholder: string;
  educationalBackgroundFieldPlaceholder: string; educationalBackgroundRequired: string;
  deviceManagement: string; emailNotifications: string; currentPassword: string; newPassword: string;
  confirmPassword: string; save: string; saved: string;
};


const ageRanges = ["Under 18", "18–24", "25–34", "35–44", "45–54", "55–64", "65+"];
const educationLevels = ["Secondary education", "Undergraduate", "Postgraduate", "Doctorate", "Other"];

type SettingsProfile = Required<Pick<ProfileUpdateRequest,
  "nickname" | "locale" | "country" | "ageRange" | "education" | "educationalBackground">>;

function formValues(profile: SettingsProfile) {
  return {
    nickname: profile.nickname, locale: profile.locale, country: profile.country ?? "", suggested: false,
    ageRange: profile.ageRange ?? "", education: profile.education ?? "",
    backgroundCategory: profile.educationalBackground?.category ?? null,
    backgroundField: profile.educationalBackground?.field ?? null,
  };
}

type Draft = ReturnType<typeof formValues>;

function changes(saved: SettingsProfile, draft: Draft): ProfileUpdateRequest {
  const update: ProfileUpdateRequest = {};
  const name = normaliseName(draft.nickname);
  if (name !== normaliseName(saved.nickname)) update.nickname = name;
  if (draft.locale !== saved.locale) update.locale = draft.locale;
  if (draft.suggested) update.countryIfUnset = draft.country;
  else if (normaliseCountryRegion(draft.country) !== normaliseCountryRegion(saved.country)) update.country = draft.country;
  if (draft.ageRange !== (saved.ageRange ?? "")) update.ageRange = draft.ageRange || null;
  if (draft.education !== (saved.education ?? "")) update.education = draft.education || null;
  const { backgroundCategory: category, backgroundField: field } = draft;
  if (category !== (saved.educationalBackground?.category ?? null) || field !== (saved.educationalBackground?.field ?? null)) {
    update.educationalBackground = category && field ? { category, field } : null;
  }
  return update;
}

export function SettingsForm({ uiLocale, initialNickname, initialEmail, initialLocale, initialCountry, initialAgeRange, initialEducation, initialEducationalBackground, hasAvatar, copy, children }: { uiLocale: "en-GB" | "zh-CN"; initialNickname: string; initialEmail: string; initialLocale: "en-GB" | "zh-CN"; initialCountry?: string | null; initialAgeRange?: string | null; initialEducation?: string | null; initialEducationalBackground?: EducationalBackground | null; hasAvatar: boolean; copy: Copy; children?: ReactNode }) {
  const design = getMessages(uiLocale).settingsDesign;
  const nameCopy = getMessages(uiLocale).auth;
  const [saved, setSaved] = useState<SettingsProfile>({
    nickname: initialNickname, locale: initialLocale, country: initialCountry ?? null,
    ageRange: initialAgeRange ?? null, education: initialEducation ?? null,
    educationalBackground: initialEducationalBackground ?? null,
  });
  const [draft, setDraft] = useState(() => formValues(saved));
  const { nickname, locale, country, ageRange, education, backgroundCategory, backgroundField } = draft;
  const pendingEdits = useRef<Partial<Draft>>({});
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const { avatar, headers, retryCleanup, saved: pictureSaved } = useProfilePicture(hasAvatar);
  const [avatarError, setAvatarError] = useState("");
  const avatarMessage = avatarError || (retryCleanup
    ? uiLocale === "zh-CN" ? "头像已移除，请重试以完成文件清理。" : "Avatar removed. Retry to finish file cleanup."
    : "");
  const [cropFile, setCropFile] = useState<File | null>(null);
  const switchingLanguage = busy && locale !== saved.locale;

  function edit(fields: Partial<Draft>) {
    if (busy) Object.assign(pendingEdits.current, fields);
    setDraft(current => ({ ...current, ...fields }));
    setMessage("");
  }

  useEffect(() => {
    if (initialCountry || !navigator.language) return;
    const region = new Intl.Locale(navigator.language).region;
    if (region && isCountryRegionCode(region)) {
      setDraft(current => current.country ? current : { ...current, country: region, suggested: true });
    }
  }, [initialCountry]);

  function selectAvatar(file: File | undefined) {
    if (!file) return;
    setAvatarError("");
    if (!["image/jpeg", "image/png"].includes(file.type)) { setAvatarError(design.imageTypeError); return; }
    if (file.size > 5 * 1024 * 1024) { setAvatarError(design.imageSizeError); return; }
    setCropFile(file);
  }

  async function uploadAvatar(file: File) {
      const form = new FormData(); form.set("file", file);
      const response = await fetch("/api/my-learning/avatar", { method: "POST", headers, body: form });
      const data = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || !data.ok) throw new Error(design.imageUploadError);
      pictureSaved(response, true);
      setCropFile(null);
  }

  async function removeAvatar() {
    setAvatarError("");
    try {
      const response = await fetch("/api/my-learning/avatar", { method: "DELETE", headers });
      const data = await response.json() as { ok?: boolean; error?: string; removed?: boolean; cleanupPending?: boolean };
      const pending = response.status === 503 && data.removed && data.cleanupPending;
      if (!pending && (!response.ok || !data.ok)) throw new Error(data.error || design.imageRemoveError);
      pictureSaved(response, false, Boolean(pending));
    } catch (requestError) {
      setAvatarError(requestError instanceof Error ? requestError.message : design.imageRemoveError);
    }
  }


  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setMessage(""); setError("");
    if (!isValidAccountName(nickname)) { setError(isNameTooLong(nickname) ? nameCopy.nameTooLong : nameCopy.nameInvalid); return; }
    if (!country) { setError(design.countryRequired); return; }
    if (backgroundCategory && !backgroundField) { setError(copy.educationalBackgroundRequired); return; }
    const update = changes(saved, draft);
    pendingEdits.current = {};
    setBusy(true);
    try {
      const response = await fetch("/api/me/profile", Object.keys(update).length
        ? { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(update) }
        : { method: "GET", cache: "no-store" });
      const data = await response.json() as { ok?: boolean; code?: string; user?: SettingsProfile };
      if (!response.ok || !data.ok || !data.user) {
        if (data.code === "EDUCATIONAL_BACKGROUND_INVALID") {
          setError(copy.educationalBackgroundRequired);
          return;
        }
        throw new Error(data.code === "CURRENT_PASSWORD_INCORRECT" ? design.currentPasswordIncorrect : data.code === "NEW_PASSWORD_TOO_SHORT" ? design.newPasswordTooShort : design.saveError);
      }
      // Keep edits made after submit. A later save compares them with this receipt.
      setSaved(data.user);
      setDraft({ ...formValues(data.user), ...pendingEdits.current });
      if (!Object.keys(pendingEdits.current).length) setMessage(copy.saved);
      if (update.locale) window.location.assign(`/${update.locale}/account/my-learning/settings`);
    } catch (requestError) { setError(requestError instanceof Error && [design.currentPasswordIncorrect, design.newPasswordTooShort, design.saveError].includes(requestError.message) ? requestError.message : design.saveError); }
    finally { setBusy(false); }
  }

  const initial = (nickname.trim()[0] || "L").toUpperCase();
  return <PortalProvider locale={uiLocale}><ConfigProvider theme={{ token: { controlHeight: 38, borderRadius: 6, colorBorder: "#cbd5e1", fontSize: 14 } }}>
  <form className={`portal-form settings-form settings-design-form ${styles.root}`} onSubmit={submit}>
    {cropFile && <AvatarCropper file={cropFile} locale={uiLocale} onSave={uploadAvatar} onCancel={() => setCropFile(null)} />}
    <section className="settings-design-section settings-profile-section" aria-labelledby="settings-profile-heading">
      <h2 id="settings-profile-heading">{design.profile}</h2>
      <p className="settings-section-intro">{design.profileIntro}</p>
      <div className="settings-profile-grid">
        <div className="avatar-settings">
          <div className="avatar-preview">{avatar ? <img src={avatar} alt={copy.avatar} /> : <span aria-hidden="true">{initial}</span>}</div>
          <div><div className="backoffice-row-actions"><label hidden className="portal-button portal-button-secondary avatar-upload">{copy.uploadAvatar}<input type="file" aria-label={copy.uploadAvatar} accept="image/jpeg,image/png" onChange={(event) => { selectAvatar(event.target.files?.[0]); event.target.value = ''; }} /></label>{avatar || retryCleanup ? <PortalButton className="portal-button portal-button-secondary" onClick={() => void removeAvatar()}>{avatar ? copy.removeAvatar : uiLocale === "zh-CN" ? "重试清理" : "Retry cleanup"}</PortalButton> : null}</div><p hidden className="settings-hint">{design.avatarRules}</p></div>
        </div>
        <div className="settings-profile-fields">
          <label>{copy.nickname}<Input disabled={switchingLanguage} value={nickname} autoComplete="name" onChange={event => { event.currentTarget.setCustomValidity(""); edit({ nickname: event.target.value }); }} onInvalid={event => event.currentTarget.setCustomValidity(nameCopy.nameInvalid)} onPaste={event => {
            const pasted = normalisePastedName(event.clipboardData.getData("text"));
            event.preventDefault();
            const input = event.currentTarget;
            input.setCustomValidity("");
            edit({ nickname: input.value.slice(0, input.selectionStart ?? 0) + pasted + input.value.slice(input.selectionEnd ?? input.value.length) });
          }} required /></label>
          <label>{copy.email}<Input value={initialEmail} readOnly disabled /></label>
        </div>
      </div>
      {avatarMessage ? <p className="portal-form-error" role="alert">{avatarMessage}</p> : null}
    </section>
    <section className="settings-design-section settings-details-section" aria-labelledby="settings-details-heading">
      <h2 id="settings-details-heading">{design.personalDetails}</h2>
      <p className="settings-section-intro">{design.detailsIntro}</p>
      <div className="settings-details-grid">
        <label htmlFor="settings-country">{copy.country}<Select<string, CountryOption> id="settings-country" aria-label={copy.country} style={{ width: "100%", height: 38 }} value={normaliseCountryRegion(country) || undefined} disabled={switchingLanguage} onSelect={value => edit({ country: value, suggested: false })} showSearch={{ filterOption: matchesCountryOption }} placeholder={copy.countryPlaceholder} options={countryOptions(uiLocale, saved.country)}/></label>
        <div className="settings-background-field" role="group" aria-labelledby="settings-background-label">
          <span id="settings-background-label">{copy.educationalBackground}</span>
          <div className={styles.backgroundSelects}>
            <Select<EducationalBackgroundCategory | null>
              aria-labelledby="settings-background-label" style={{ width: "100%", height: 38 }}
              disabled={busy} allowClear showSearch={false} popupMatchSelectWidth={false}
              value={backgroundCategory} placeholder={copy.educationalBackgroundPlaceholder}
              options={[
                { value: "science", label: design.educationalBackgroundCategories.science },
                { value: "humanities", label: design.educationalBackgroundCategories.humanities },
              ]}
              onChange={category => edit({ backgroundCategory: category ?? null, backgroundField: null })}
            />
            {backgroundCategory && <Select<EducationalBackgroundField | null>
              aria-label={copy.educationalBackgroundField} style={{ width: "100%", height: 38 }}
              disabled={busy} showSearch={false} popupMatchSelectWidth={false}
              value={backgroundField} placeholder={copy.educationalBackgroundFieldPlaceholder}
              options={educationalBackgroundFields[backgroundCategory].map(field => ({
                value: field, label: design.educationalBackgroundFields[field],
              }))}
              onChange={field => edit({ backgroundField: field })}
            />}
          </div>
        </div>
        <label htmlFor="settings-age">{copy.ageRange}<Select id="settings-age" aria-label={copy.ageRange} style={{ width: "100%", height: 38 }} allowClear value={ageRange || undefined} disabled={switchingLanguage} onChange={value => edit({ ageRange: value || "" })} placeholder={copy.agePlaceholder} options={ageRanges.map((item, index) => ({ value: item, label: design.ageLabels[index] }))}/></label>
        <label htmlFor="settings-education">{copy.education}<Select id="settings-education" aria-label={copy.education} style={{ width: "100%", height: 38 }} allowClear value={education || undefined} disabled={switchingLanguage} onChange={value => edit({ education: value || "" })} placeholder={copy.educationPlaceholder} options={educationLevels.map((item, index) => ({ value: item, label: design.educationLabels[index] }))}/></label>
      </div>
    </section>
    {children}
    <section className="settings-design-section" aria-labelledby="settings-preferences-heading">
      <h2 id="settings-preferences-heading">{copy.language}</h2>
      <label htmlFor="settings-language"><span className="sr-only">{copy.language}</span><Select id="settings-language" aria-label={copy.language} style={{ width: "100%", height: 38 }} value={locale} disabled={busy} onChange={value => edit({ locale: value })} options={[{ value: "en-GB", label: copy.english }, { value: "zh-CN", label: copy.chinese }]}/></label>
    </section>

    {error ? <p className="portal-form-error" role="alert">{error}</p> : null}{message ? <p className="portal-success" role="status">{message}</p> : null}
    <div className="settings-save-row"><PortalButton className="portal-button portal-button-primary" type="primary" htmlType="submit" disabled={busy} loading={busy}>{copy.save}</PortalButton></div>
  </form></ConfigProvider></PortalProvider>;
}
