export const defaultVideoLabels = {
  videoSurfacePlay: "Play video",
  videoSurfacePause: "Pause video",
  videoPlay: "Play",
  videoPause: "Pause",
  videoSeek: "Seek",
  videoVolume: "Volume",
  videoMute: "Mute",
  videoUnmute: "Unmute",
  videoFullscreen: "Toggle fullscreen",
  videoSpeed: "Playback speed",
  videoNormalSpeed: "1.0×",
  videoSpeedDefault: "Speed",
  videoPipEnter: "Enter picture-in-picture",
  videoPipExit: "Exit picture-in-picture",
  videoPipUnsupported: "Picture-in-picture is unavailable in this browser",
};

export type VideoPlayerLabels = Record<keyof typeof defaultVideoLabels, string>;
