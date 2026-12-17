export type LoginDeviceType = "pc" | "mobile";

export type LoginDeviceLabels = {
  type: LoginDeviceType | null;
  system: string | null;
  browser: string | null;
};

export type LoginDevice = LoginDeviceLabels & { countryCode: string | null };
