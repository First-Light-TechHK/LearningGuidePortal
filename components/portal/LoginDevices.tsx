"use client";

import { useEffect, useState } from "react";
import { classifyLoginDevice, hasMissingLoginDeviceLabels, mergeLoginDeviceLabels } from "@/lib/loginDeviceLabels";
import type { LoginDevice, LoginDeviceLabels } from "@/contracts/login-devices";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import styles from "./login-devices.module.css";

export function LoginDevices({ devices, currentDeviceIndex, locale }: { devices: LoginDevice[]; currentDeviceIndex: number; locale: Locale }) {
  const currentNeedsLabels = currentDeviceIndex >= 0 && hasMissingLoginDeviceLabels(devices[currentDeviceIndex]);
  const [currentLabels, setCurrentLabels] = useState<LoginDeviceLabels>();
  useEffect(() => {
    if (currentNeedsLabels) setCurrentLabels(classifyLoginDevice(navigator.userAgent));
  }, [currentNeedsLabels]);
  const visibleDevices = currentNeedsLabels && currentLabels
    ? devices.map((device, index) => index === currentDeviceIndex ? { ...device, ...mergeLoginDeviceLabels(device, currentLabels) } : device)
    : devices;
  const messages = getMessages(locale);
  const copy = messages.settingsDesign.loginDevices;
  const regions = new Intl.DisplayNames(locale, { type: "region", fallback: "none" });
  const groups = (["pc", "mobile", null] as const).map(type => ({
    type,
    label: type === null ? copy.unknown : copy[type],
    devices: visibleDevices.filter(device => device.type === type),
  }));

  function regionName(countryCode: string | null) {
    if (!countryCode || !/^[A-Z]{2}$/.test(countryCode) || countryCode === "ZZ") return copy.unknown;
    return countryCode === "HK" ? copy.hongKong : regions.of(countryCode) ?? copy.unknown;
  }

  return <section className="settings-design-section" aria-labelledby="settings-device-heading">
    <h2 id="settings-device-heading">{messages.settingsPage.deviceManagement}</h2>
    <p className="settings-section-intro">{copy.intro}</p>
    <table className={styles.table} aria-labelledby="settings-device-heading">
      <thead><tr>
        <th scope="col">{copy.type}</th>
        <th scope="col">{copy.device}</th>
        <th scope="col">{copy.location}</th>
      </tr></thead>
      <tbody>{groups.map(group => group.devices.length > 0
        ? group.devices.map((device, index) => <tr key={`${group.type}-${index}`}>
          <td>{group.label}</td>
          <td>{device.system || device.browser ? `${device.system ?? copy.unknown} · ${device.browser ?? copy.unknown}` : copy.unknown}</td>
          <td>{regionName(device.countryCode)}</td>
        </tr>)
        : group.type && <tr key={group.type}>
          <td>{group.label}</td>
          <td colSpan={2}>{copy.none}</td>
        </tr>)}</tbody>
    </table>
  </section>;
}
