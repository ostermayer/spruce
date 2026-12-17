/**
 * The terms a video played through YouTube's player comes under, as Spruce asks for them before
 * the first one loads (`YoutubeNoticeCard`) and lists them after (the Video tab's info link and
 * Settings → About): YouTube API Services Terms; Developer Policies, section III.A.
 */
export const YOUTUBE_TERMS_URL = 'https://www.youtube.com/t/terms';
export const GOOGLE_PRIVACY_URL = 'https://policies.google.com/privacy';
export const SPRUCE_PRIVACY_URL = 'https://spruceapp.fm/privacy/';
export const SPRUCE_TERMS_URL = 'https://spruceapp.fm/terms/';

/**
 * The version of the agreement the listener gave. A later change of the terms or the policy
 * bumps it, and the notice asks again.
 */
export const YOUTUBE_NOTICE_VERSION = '2026-12-16';

export const YOUTUBE_NOTICE_TITLE = 'Videos Play Through YouTube';
export const YOUTUBE_NOTICE_TEXT =
  "Spruce plays this video in YouTube's own player, which loads from YouTube. If you agree, YouTube's Terms of Service and Google's Privacy Policy apply to the videos you watch here, along with Spruce's Privacy Policy and Terms.";
export const YOUTUBE_NOTICE_AGREE = 'Agree and Watch';
export const YOUTUBE_NOTICE_DECLINE = 'Not Now';
/** On decline: the video in YouTube's app or site, outside Spruce; nothing loads here. */
export const YOUTUBE_NOTICE_OUTSIDE = 'Watch on YouTube Instead';
/** The Video tab's small link to these terms, after the agreement too. */
export const YOUTUBE_TERMS_INFO_LABEL = 'YouTube Terms & Privacy';

export const YOUTUBE_TERMS_LINKS: readonly { label: string; url: string }[] = [
  { label: 'YouTube Terms of Service', url: YOUTUBE_TERMS_URL },
  { label: 'Google Privacy Policy', url: GOOGLE_PRIVACY_URL },
  { label: 'Spruce Privacy Policy', url: SPRUCE_PRIVACY_URL },
  { label: 'Spruce Terms', url: SPRUCE_TERMS_URL },
];

let agreed = false;

/** The listener agreed (now, or on an earlier launch to this version: the stored agreement). */
export function markYoutubeNoticeRead(): void {
  agreed = true;
}

/** Whether a YouTube video may load inline without asking first. */
export function youtubeNoticeRead(): boolean {
  return agreed;
}

/** Whether a stored agreement is to the current version. */
export function isCurrentYoutubeAgreement(stored: string | null | undefined): boolean {
  return stored === YOUTUBE_NOTICE_VERSION;
}
