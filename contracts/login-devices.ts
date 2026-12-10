export type LoginDeviceType = "pc" | "mobile";

export type LoginDevice = {
  type: LoginDeviceType | null;
  system: string | null;
  browser: string | null;
  countryCode: string | null;
};
