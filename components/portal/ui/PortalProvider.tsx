"use client";

import React from "react";

import { ConfigProvider } from "antd";
import enGB from "antd/locale/en_GB";
import zhCN from "antd/locale/zh_CN";
import { LoaderCircle } from "lucide-react";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { Locale } from "@/lib/i18n/config";

const PortalContext = createContext(false);
const query = "(prefers-reduced-motion: reduce)";
// AntD adds a provider the first time motion is disabled. Start with that
// stable tree on SSR, hydration and client-only mounts so changing the OS
// preference never remounts forms or replays page-entry effects.
function useReducedMotion() {
  const [reduced, setReduced] = useState(true);
  useEffect(() => {
    const media = window.matchMedia(query);
    const sync = () => setReduced(media.matches);
    media.addEventListener("change", sync);
    sync();
    return () => media.removeEventListener("change", sync);
  }, []);
  return reduced;
}

/** Route scope; also supports the shared account menu on legacy learner routes. */
export function PortalProvider({ locale, children }: { locale: Locale; children: ReactNode }) {
  const inherited = useContext(PortalContext);
  return inherited ? children : <PortalTheme locale={locale}>{children}</PortalTheme>;
}

function PortalTheme({ locale, children }: { locale: Locale; children: ReactNode }) {
  const reducedMotion = useReducedMotion();
  return <ConfigProvider
    prefixCls="lg-ant"
    locale={locale === "zh-CN" ? zhCN : enGB}
    button={{ autoInsertSpace: false, loadingIcon: <LoaderCircle size={16} aria-hidden="true" className="portal-control-spinner" /> }}
    theme={{ inherit: false, token: {
      colorPrimary: "#155dfc", colorText: "#15233a", colorTextSecondary: "#64728b",
      colorBorder: "#d0d5dd", borderRadius: 8, controlHeight: 42,
      fontFamily: "Inter, ui-sans-serif, system-ui, sans-serif", fontSize: 14,
      motion: !reducedMotion,
    }, components: { Button: { fontWeight: 600, primaryShadow: "none", defaultShadow: "none" } } }}
  ><PortalContext.Provider value={true}>{children}</PortalContext.Provider></ConfigProvider>;
}
