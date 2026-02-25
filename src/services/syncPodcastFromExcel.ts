import Parser from "rss-parser";
import path from "path";

import { supabase } from "../supabase.js";
import {
  EPISODE_LIMIT,
  EPISODES_TABLE,
  SKIP_DUPLICATES,
  PROGRAMS_TABLE,
  SYNC_CATEGORY,
  SYNC_THEMES,
  TYPE,
  DOWNLOAD_FILES,
  DOWNLOAD_LIMIT,
  GLOBAL_CATEGORY_ID,
} from "../constants.js";

import { formatDateYYMMDD, formatDuration, retryAsync } from "../utils.js";
import {
  sanitizeFileName,
  downloadEpisodeFiles,
  downloadEpisodesFromDb,
  syncCategoryMapping,
  syncThemeMapping,
} from "./syncPodcastCommon.js";

const parser = new Parser();

/* =========================================================
   타입 정의
========================================================= */
type SyncPodcastParams = {
  rssUrl: string;
  programTitle: string;
  subtitle?: string | null;
  language: string[];
  country: string;
  categoryId?: string | number;
  orderPopular?: number;
};

/* =========================================================
   메인 함수
========================================================= */
export async function syncPodcastFromExcel({
  rssUrl,
  programTitle,
  subtitle,
  language,
  country,
  categoryId,
  orderPopular,
}: SyncPodcastParams) {
  /* ---------------- 기존 프로그램 조회 ---------------- */

  const { data: existingProgram } = await supabase
    .from(PROGRAMS_TABLE)
    .select("id,img_url")
    .eq("title", programTitle)
    .maybeSingle();

  /* ---------------- 에피소드 개수 사전 체크 ---------------- */

  if (existingProgram) {
    const { count } = await supabase
      .from(EPISODES_TABLE)
      .select("*", { count: "exact", head: true })
      .eq("program_id", existingProgram.id);

    const currentCount = count ?? 0;

    if (currentCount >= EPISODE_LIMIT) {
      console.log(
        `⏭ ${programTitle}: 이미 ${currentCount}개 → EPISODE_LIMIT(${EPISODE_LIMIT}) 충족`,
      );

      // 카테고리 매핑 진행
      await syncCategoryMapping(
        existingProgram.id,
        categoryId,
        country,
        programTitle,
      );

      // 테마 매핑 진행
      await syncThemeMapping(existingProgram.id, orderPopular, programTitle);

      // 다운로드만 진행 (DB 기준)
      if (DOWNLOAD_FILES) {
        console.log(`📥 에피소드 충족, 다운로드만 진행: ${programTitle}`);
        await downloadEpisodesFromDb(
          existingProgram.id,
          country,
          programTitle,
          existingProgram.img_url ?? null,
          DOWNLOAD_LIMIT,
        );
      }

      return;
    }
  }

  /* ---------------- RSS 파싱 ---------------- */

  const feed = await retryAsync(() => parser.parseURL(rssUrl), 2, 1500);

  /* ---------------- 프로그램 처리 ---------------- */

  const programImage = feed.itunes?.image ?? feed.image?.url ?? null;

  const { data: program, error: programError } = await supabase
    .from(PROGRAMS_TABLE)
    .upsert(
      {
        title: programTitle,
        subtitle: subtitle ?? null,
        img_url: programImage,
        type: TYPE,
        language,
      },
      {
        onConflict: "title",
        ignoreDuplicates: SKIP_DUPLICATES,
      },
    )
    .select()
    .maybeSingle();

  if (programError) throw programError;

  let finalProgram = program;

  // skip 된 경우 기존 데이터 조회
  if (!finalProgram) {
    const { data: existingProgram, error } = await supabase
      .from(PROGRAMS_TABLE)
      .select()
      .eq("title", programTitle)
      .single();

    if (error) throw error;
    finalProgram = existingProgram;
  }

  console.log(`✅ 프로그램 확보: ${programTitle}`);

  /* ---------------- 카테고리 연결 ---------------- */

  await syncCategoryMapping(finalProgram.id, categoryId, country, programTitle);

  /* ---------------- 테마 프로그램 매핑 (themes_programs) ---------------- */

  await syncThemeMapping(finalProgram.id, orderPopular, programTitle);

  /* ---------------- 다운로드 기본 경로 ---------------- */

  const baseDir = path.join(
    process.cwd(),
    "downloads_compress",
    sanitizeFileName(programTitle),
  );

  /* ---------------- 현재 에피소드 개수 재확인 ---------------- */

  const { count } = await supabase
    .from(EPISODES_TABLE)
    .select("*", { count: "exact", head: true })
    .eq("program_id", finalProgram.id);

  const currentCount = count ?? 0;
  const needCount = EPISODE_LIMIT - currentCount;

  console.log(`📦 현재 ${currentCount}개 → ${needCount}개 추가 필요`);

  /* ---------------- 에피소드 처리 ---------------- */

  /* ---------------- 기존 episode 조회 ---------------- */

  const { data: existingEpisodes } = await supabase
    .from(EPISODES_TABLE)
    .select("title")
    .eq("program_id", finalProgram.id);

  const existingTitles = new Set(existingEpisodes?.map((e) => e.title));

  /* ---------------- 신규 RSS 아이템 필터 ---------------- */

  const newItems = feed.items.filter(
    (item) => item.title && !existingTitles.has(item.title),
  );

  /* ---------------- 부족한 개수만 선택 ---------------- */

  const recentItems = newItems.slice(0, needCount);

  /* ---------------- DB 저장 (순차) ---------------- */

  const savedEpisodes: Array<{
    id?: number | null;
    title: string;
    audio_file: string | null;
    img_url: string | null;
  }> = [];

  for (const item of recentItems) {
    const episodeTitle = item.title ?? "untitled";
    const episodeImage = item.itunes?.image ?? programImage ?? null;

    const { data: upsertedEpisode, error: episodeError } = await supabase
      .from(EPISODES_TABLE)
      .upsert(
        {
          program_id: finalProgram.id,
          title: episodeTitle,
          img_url: episodeImage,
          audio_file: item.enclosure?.url ?? null,
          date: formatDateYYMMDD(item.pubDate),
          duration: formatDuration(item.itunes?.duration),
          type: TYPE,
          language,
        },
        {
          onConflict: "program_id,title",
          ignoreDuplicates: SKIP_DUPLICATES,
        },
      )
      .select("id")
      .maybeSingle();

    if (episodeError) {
      console.error(
        "❌ EPISODE INSERT ERROR:",
        episodeTitle,
        episodeError.message,
      );
    } else {
      let episodeId = upsertedEpisode?.id ?? null;
      if (episodeId === null) {
        const { data: existingEpisode } = await supabase
          .from(EPISODES_TABLE)
          .select("id")
          .eq("program_id", finalProgram.id)
          .eq("title", episodeTitle)
          .maybeSingle();
        episodeId = existingEpisode?.id ?? null;
      }

      savedEpisodes.push({
        id: episodeId,
        title: episodeTitle,
        audio_file: item.enclosure?.url ?? null,
        img_url: episodeImage,
      });
    }
  }

  /* ---------------- 다운로드 (병렬) ----------------*/

  if (!DOWNLOAD_FILES) {
    console.log(`⏭ 다운로드 스킵: ${programTitle}`);
    return;
  }

  // 다운로드 대상 선택 (실제 DB에 추가된 에피소드만)
  const downloadItems =
    DOWNLOAD_LIMIT > 0 ? savedEpisodes.slice(0, DOWNLOAD_LIMIT) : savedEpisodes;

  await downloadEpisodeFiles(
    baseDir,
    finalProgram.id,
    country,
    downloadItems,
    programImage,
    programTitle,
  );

  console.log(`🎉 synced + downloaded 완료: ${programTitle}`);
}
