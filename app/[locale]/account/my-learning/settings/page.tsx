import { redirect } from "next/navigation";
import { currentSettingsAccount } from "@/services/productAuth";
import { getMessages } from "@/lib/i18n/messages";
import { localeFrom } from "@/lib/i18n/config";
import { AccountNav } from "@/components/portal/AccountNav";
import { SettingsAvatarScope } from "@/components/portal/SettingsAvatar";
import { avatarVersion } from "@/services/avatar";
import { SettingsForm } from "@/components/portal/SettingsForm";
import { LoginDevices } from "@/components/portal/LoginDevices";
import { PortalHeader } from "@/components/portal/PortalHeader";
import { PortalFooter } from "@/components/portal/PortalFooter";

export default async function SettingsPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale: rawLocale } = await params;
  const locale = localeFrom(rawLocale);
  const account = await currentSettingsAccount();
  if (!account) redirect(`/${locale}/portal/sign-in?returnTo=/${locale}/account/my-learning/settings`);
  const { user, displayDevices: devices, currentDeviceIndex } = account;
  const messages = getMessages(locale);
  return <main className="portal-page portal-account-page settings-design-page"><SettingsAvatarScope locale={locale} key={user.id} version={avatarVersion(user)} hasAvatar={Boolean(user.avatarPath)}><PortalHeader locale={locale} active="my-learning" signedIn serverUserId={user.id} displayName={user.nickname} avatarUrl={user.avatarPath ? "/api/my-learning/avatar" : undefined} /><AccountNav locale={locale} copy={messages.account} /><section className="portal-section portal-section-first account-settings-page"><h1>{messages.settingsPage.title}</h1><p className="settings-page-intro">{messages.settingsDesign.intro}</p><SettingsForm uiLocale={locale} initialNickname={user.nickname} initialEmail={user.email ?? ""} initialLocale={user.locale} initialCountry={user.country} initialAgeRange={user.ageRange} initialEducation={user.education} initialEducationalBackground={user.educationalBackground} hasAvatar={Boolean(user.avatarPath)} copy={messages.settingsPage}><LoginDevices devices={devices} currentDeviceIndex={currentDeviceIndex} locale={locale} /></SettingsForm></section></SettingsAvatarScope><PortalFooter locale={locale} /></main>;
}
