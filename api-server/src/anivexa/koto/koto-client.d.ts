// Type declarations for the plain-JS KotoPlay data client (koto-client.js),
// the KOTO VERSION's catalog + id-mapping data source. See koto-client.js for
// the full endpoint documentation.
// @ts-nocheck

/** Raw KotoPlay /data/home payload (lists of internal ids + full cards). */
export interface KotoHome {
  lists: Record<string, number[]>;
  anime: KotoCard[];
  community_posts?: unknown[];
  users?: unknown[];
}

/** KotoPlay catalog card (subset of fields this app consumes). */
export interface KotoCard {
  id: number;
  slug: string;
  title: string;
  alternative?: string;
  rating?: string;
  poster?: string;
  background_image?: string;
  spotlight_bg?: string;
  type?: string;
  aired?: string;
  status?: string;
  duration?: number | string;
  score?: number | string;
  year?: number | null;
  total_views?: number;
  mal_id?: number | null;
  ani_id?: number | null;
  ep_count?: number | null;
  sub_count?: number | null;
  dub_count?: number | null;
  latest_ep?: number | null;
  schedule_time?: number | null;
  genres?: Array<string | { slug?: string; name?: string }>;
  studios?: Array<string | { slug?: string; name?: string }>;
}

/** KotoPlay full anime record (card fields + chapters + related ids). */
export interface KotoAnime extends KotoCard {
  description?: string;
  short_description?: string;
  season?: string | null;
  producers?: string[];
  updated_at?: number;
  related?: number[];
  seasons?: number[];
  chapters?: KotoChapter[];
}

/** KotoPlay episode record (per-episode). */
export interface KotoChapter {
  id: number;
  chapter_number: string;
  title?: string;
  jp_title?: string | null;
  is_filler?: number;
  is_sub?: number;
  is_dub?: number;
  s_id?: number;
  mal_id?: number;
  updated_at?: number;
  views?: number;
}

/** KotoPlay /data/servers per-audio server entry. */
export interface KotoServerEntry {
  name: string;
  link: string;
  skip_data?: { intro?: [number, number]; outro?: [number, number] };
}

export declare function kotoHome(): Promise<KotoHome>;
export declare function kotoSuggest(q: string): Promise<{ anime: KotoCard[] }>;
export declare function kotoBrowse(
  params: Record<string, string | number | undefined | null>,
  page?: number,
): Promise<{ anime: KotoCard[]; ids: number[]; page: number; per: number; has_more: boolean }>;
export declare function kotoSchedule(): Promise<{
  items: Array<{ id: number; slug: string; title: string; episode: number; airing_at: number; type?: string; delayed?: number }>;
  anime: Array<{ id: number; slug: string; title: string; poster?: string }>;
  window_start: number;
  window_end: number;
}>;
export declare function kotoAnimeBySlug(slug: string): Promise<{ anime: KotoAnime[] }>;
export declare function kotoCards(ids: number[]): Promise<KotoCard[]>;
export declare function kotoServers(chapterId: number | string): Promise<{
  servers: { sub?: KotoServerEntry[]; dub?: KotoServerEntry[] };
}>;
export declare function resolveKotoByAnilistId(
  anilistId: number | string,
): Promise<{ card: KotoCard; anime: KotoAnime } | null>;
export declare function resolveKotoCardByAnilistId(anilistId: number | string): Promise<KotoCard | null>;
export declare function rememberKotoCard(card: KotoCard): void;
export declare function kotoCardToAlCard(c: KotoCard): {
  id: number; title: string; posterUrl: string; type: string | null;
  year: number | null; color: null; score: number | null;
  episodes: number | null; status: string | null;
};
export declare function kotoCardToHero(c: KotoCard): {
  id: number; title: string; type: string | null; year: number | null;
  status: string | null; rating: number | null; description: string;
  posterUrl: string; bannerUrl: string | null; color: null;
  episodes: number | null; genres: string[];
};
export declare function kotoAnimeToDetails(
  record: KotoAnime,
  relatedCards?: KotoCard[],
  seasonCards?: KotoCard[],
): Record<string, unknown>;
export declare function kotoChaptersToEpisodes(record: KotoAnime): Array<Record<string, unknown>>;
export declare function kotoThumbHost(): string;
export declare function kotoEpisodeThumb(record: KotoAnime, chapter: KotoChapter): string | null;
export declare function kotoTitleForAnilistId(
  anilistId: number | string,
): Promise<{ title: string; color: null } | null>;
