"use client";

import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { pictureUrl } from "@/lib/avatarUrl";
import { localeFrom } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";

function usePicture(hasAvatar: boolean, version?: string) {
  const [picture, render] = useState({ version, retryCleanup: false, src: hasAvatar ? pictureUrl(version) : undefined });
  const current = useRef(picture);
  // Both a read and a write can arrive late. Neither can replace a newer view.
  const apply = useCallback((seen: typeof picture, next: typeof picture) => {
    if (current.current !== seen) return;
    current.current = next;
    render(next);
  }, []);
  return { picture, current, apply };
}

type Scope = ReturnType<typeof usePicture> & { changedOwner: (changed: boolean) => void };
export const SettingsAvatar = createContext<Scope | null>(null);

export function SettingsAvatarScope({ hasAvatar, version, locale, children }: {
  hasAvatar: boolean; version: string; locale?: string; children: ReactNode;
}) {
  const value = usePicture(hasAvatar, version);
  const [changed, changedOwner] = useState(false);
  if (changed) return <p role="status"><a href="">
    {getMessages(localeFrom(locale)).settingsDesign.accountChanged}
  </a></p>;
  return <SettingsAvatar.Provider value={{ ...value, changedOwner }}>{children}</SettingsAvatar.Provider>;
}

export function useProfilePicture(hasAvatar: boolean) {
  const local = usePicture(hasAvatar);
  const { picture, apply } = useContext(SettingsAvatar) ?? local;
  return {
    avatar: picture.src,
    retryCleanup: picture.retryCleanup,
    headers: picture.version ? { "X-Avatar-Version": picture.version } : undefined,
    saved(response: Response, present: boolean, retryCleanup = false) {
      // An incomplete response must never turn the next conditional edit into a blind write.
      const version = response.headers.get("X-Avatar-Version") || picture.version;
      apply(picture, { version, retryCleanup, src: present ? pictureUrl(version) : undefined });
    },
  };
}
