import fetch from "node-fetch";
import fs from "fs";
import path from "path";
import { spawn } from "node:child_process";

import { supabase } from "../supabase.js";
import { isR2Configured, uploadLocalFileToR2 } from "../r2.js";
import {
  PROGRAMS_CATEGORIES_TABLE,
  PROGRAMS_TABLE,
  SYNC_CATEGORY,
  GLOBAL_CATEGORY_ID,
  SYNC_THEMES,
  THEMES_PROGRAMS_TABLE,
  THEME_ID,
  DOWNLOAD_FILES,
  EPISODES_TABLE,
  IMAGE_TARGET_MAX_KB,
} from "../constants.js";

/* =========================================================
   카테고리 매핑 (이름 → ID)
========================================================= */
export const CATEGORY_NAME_TO_ID: Record<string, number> = {
  엔터테인먼트: 59,
  "뉴스·시사": 60,
  "비즈니스·경제": 61,
  "교육·자기계발": 62,
  "지식·교양": 63,
  오디오드라마: 64,
  "웰니스(종교·철학)": 66,
};

export function normalizeCategoryName(value: string) {
  return value.replace(/\s+/g, "").replace(/・/g, "·");
}

export function resolveCategoryId(
  categoryId: string | number | undefined,
  categoryName: string | undefined,
): string | number | undefined {
  if (categoryId !== undefined && categoryId !== "") {
    return categoryId;
  }

  if (typeof categoryName !== "string" || categoryName.trim() === "") {
    return undefined;
  }

  const normalizedName = normalizeCategoryName(categoryName);
  return CATEGORY_NAME_TO_ID[normalizedName];
}

/* =========================================================
   파일명 정리 (공백 유지 + 윈도우 금지문자만 제거)
========================================================= */
export function sanitizeFileName(name: string) {
  return name.replace(/[\/\\:*?"<>|]/g, "").trim();
}

export function getUrlExtension(url: string, fallback: string) {
  const cleanUrl = url.split("?")[0];
  const ext = cleanUrl?.split(".").pop();

  if (!ext || ext.length > 6) {
    return fallback;
  }

  return ext;
}

/* =========================================================
   파일 다운로드 (이미 있으면 스킵, 타임아웃 10초)
========================================================= */
export async function downloadFile(url: string, filePath: string) {
  if (fs.existsSync(filePath)) {
    console.log("⏭ 이미 존재해서 스킵:", filePath);
    return;
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000); // 10초 타임아웃

    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timeout);

    if (!res.ok) {
      console.error("❌ 다운로드 실패:", url);
      return;
    }

    const buffer = Buffer.from(await res.arrayBuffer());

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, buffer);

    console.log("✅ 파일 저장:", filePath);
  } catch (err) {
    console.error("❌ 파일 다운로드 오류:", url);
  }
}

export async function downloadAndCompressAudioFromUrlToRecommendedMp3(
  audioUrl: string,
  outputPath: string,
) {
  if (fs.existsSync(outputPath)) {
    console.log("⏭ 이미 존재해서 스킵:", outputPath);
    return;
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  return new Promise<void>((resolve, reject) => {
    const ffmpeg = spawn(
      "ffmpeg",
      [
        "-y",
        "-i",
        audioUrl,
        "-vn",
        "-ac",
        "1",
        "-b:a",
        "64k",
        "-ar",
        "44100",
        outputPath,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    let stderr = "";

    ffmpeg.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    ffmpeg.on("error", (error) => {
      reject(
        new Error(
          `Failed to start ffmpeg. Is ffmpeg installed and in PATH? (${error.message})`,
        ),
      );
    });

    ffmpeg.on("close", (code) => {
      if (code === 0) {
        console.log("✅ 오디오 압축 저장:", outputPath);
        resolve();
        return;
      }

      reject(
        new Error(
          `ffmpeg url compression failed (exit code: ${code ?? "unknown"}): ${stderr}`,
        ),
      );
    });
  });
}

export async function downloadAndCompressImageFromUrlToTargetWebp(
  imageUrl: string,
  outputPath: string,
  targetMaxKb: number = IMAGE_TARGET_MAX_KB,
) {
  if (fs.existsSync(outputPath)) {
    console.log("📂이미 존재해서 스킵:", outputPath);
    return;
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const targetBytes = targetMaxKb * 1024;
  const widths = [1600, 1400, 1200, 960, 800, 720, 640, 480];
  const qualities = [80, 72, 64, 56, 50, 45, 40];

  let bestPath: string | null = null;
  let bestSize = Number.POSITIVE_INFINITY;

  for (const width of widths) {
    for (const quality of qualities) {
      const tempPath = path.join(
        path.dirname(outputPath),
        `${path.parse(outputPath).name}.tmp.${width}.${quality}.${Date.now()}.webp`,
      );

      await new Promise<void>((resolve, reject) => {
        const ffmpeg = spawn(
          "ffmpeg",
          [
            "-y",
            "-i",
            imageUrl,
            "-vf",
            `scale='min(iw,${width})':-2`,
            "-frames:v",
            "1",
            "-c:v",
            "libwebp",
            "-q:v",
            String(quality),
            "-compression_level",
            "6",
            "-preset",
            "picture",
            tempPath,
          ],
          { stdio: ["ignore", "ignore", "pipe"] },
        );

        let stderr = "";

        ffmpeg.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
        });

        ffmpeg.on("error", (error) => {
          reject(
            new Error(
              `Failed to start ffmpeg. Is ffmpeg installed and in PATH? (${error.message})`,
            ),
          );
        });

        ffmpeg.on("close", (code) => {
          if (code === 0) {
            resolve();
            return;
          }

          reject(
            new Error(
              `ffmpeg image compression failed (exit code: ${code ?? "unknown"}): ${stderr}`,
            ),
          );
        });
      });

      const { size } = fs.statSync(tempPath);

      if (size < bestSize) {
        if (bestPath && fs.existsSync(bestPath)) {
          fs.unlinkSync(bestPath);
        }
        bestSize = size;
        bestPath = tempPath;
      } else {
        fs.unlinkSync(tempPath);
      }

      if (size <= targetBytes) {
        fs.renameSync(tempPath, outputPath);

        if (bestPath && bestPath !== outputPath && fs.existsSync(bestPath)) {
          fs.unlinkSync(bestPath);
        }

        console.log(`🖼️이미지 압축 완료 <= ${targetMaxKb}KB:`, outputPath);
        return;
      }
    }
  }

  if (!bestPath || !fs.existsSync(bestPath)) {
    throw new Error(`Image compression failed for URL: ${imageUrl}`);
  }

  fs.renameSync(bestPath, outputPath);
  console.log(
    `🖼️목표(${targetMaxKb}KB) 미달성, 최적 결과 저장(${Math.round(bestSize / 1024)}KB):`,
    outputPath,
  );
}

/* =========================================================
   카테고리 매핑
========================================================= */
export async function syncCategoryMapping(
  programId: number,
  categoryId: string | number | undefined,
  country: string,
  programTitle: string,
) {
  if (
    !SYNC_CATEGORY ||
    categoryId === undefined ||
    categoryId === GLOBAL_CATEGORY_ID
  ) {
    return;
  }

  const { error: categoryError } = await supabase
    .from(PROGRAMS_CATEGORIES_TABLE)
    .upsert(
      {
        program_id: programId,
        category_id: categoryId,
        country,
      },
      {
        onConflict: "program_id,category_id,country",
      },
    );

  if (categoryError) {
    console.error(
      "❌ PROGRAM_CATEGORY ERROR:",
      programTitle,
      categoryError.message,
    );
  }
}

/* =========================================================
   테마 매핑
========================================================= */
export async function syncThemeMapping(
  programId: number,
  orderPopular: number | undefined,
  programTitle: string,
) {
  if (!SYNC_THEMES || orderPopular === undefined) {
    return;
  }

  const { error: themeError } = await supabase
    .from(THEMES_PROGRAMS_TABLE)
    .upsert(
      {
        program_id: programId,
        theme_id: THEME_ID,
        order: orderPopular,
      },
      {
        onConflict: "program_id,theme_id",
      },
    );

  if (themeError) {
    console.error(
      "❌ THEMES_PROGRAMS ERROR:",
      programTitle,
      themeError.message,
    );
  } else {
    console.log(`✅ 테마 순위 저장: ${programTitle} (order: ${orderPopular})`);
  }
}

/* =========================================================
   에피소드 파일 다운로드
========================================================= */
export async function downloadEpisodeFiles(
  baseDir: string,
  programId: number,
  country: string,
  episodes: Array<{
    id?: number | null;
    title: string;
    audio_file: string | null;
    img_url: string | null;
  }>,
  programImage: string | null,
  programTitle: string,
) {
  if (!DOWNLOAD_FILES) {
    return;
  }

  const uploadToR2 = isR2Configured();
  if (!uploadToR2) {
    console.log(
      "ℹ️ R2 업로드 비활성화: CLOUDFLARE_R2_* 환경변수가 없어서 로컬 저장만 진행합니다.",
    );
  }

  const countryPrefix = country.toLowerCase();
  const safeProgramTitle = sanitizeFileName(programTitle);
  const r2TestPrefix = "test";

  const downloadTasks = episodes.map(async (episode) => {
    const episodeTitle = episode.title ?? "untitled";
    const safeTitle = sanitizeFileName(episodeTitle);
    const updatePayload: {
      audio_file?: string;
      img_url?: string;
    } = {};

    // 오디오 URL을 바로 압축(mp3 64k mono) 저장
    if (episode.audio_file) {
      const mp3Path = path.join(baseDir, `${safeTitle}.mp3`);

      await downloadAndCompressAudioFromUrlToRecommendedMp3(
        episode.audio_file,
        mp3Path,
      );

      if (uploadToR2) {
        const audioKey = `${r2TestPrefix}/${countryPrefix}-episodes-audio/program/${safeProgramTitle}/${safeTitle}.mp3`;
        const audioUrl = await uploadLocalFileToR2(mp3Path, audioKey);
        console.log("☁️ R2 오디오 업로드:", audioKey, "->", audioUrl);
        updatePayload.audio_file = audioUrl;
      }
    }

    // 이미지 다운로드
    if (episode.img_url) {
      const imagePath = path.join(baseDir, `${safeTitle}.webp`);

      await downloadAndCompressImageFromUrlToTargetWebp(episode.img_url, imagePath);

      if (uploadToR2) {
        const imageKey = `${r2TestPrefix}/${countryPrefix}-episodes-audio/program/${safeProgramTitle}/${safeTitle}.webp`;
        const imageUrl = await uploadLocalFileToR2(imagePath, imageKey);
        console.log("☁️ R2 이미지 업로드:", imageKey, "->", imageUrl);
        updatePayload.img_url = imageUrl;
      }
    }

    if (uploadToR2 && Object.keys(updatePayload).length > 0) {
      const updateQuery = supabase.from(EPISODES_TABLE).update(updatePayload);

      const scopedUpdateQuery =
        episode.id !== undefined && episode.id !== null
          ? updateQuery.eq("id", episode.id)
          : updateQuery.eq("program_id", programId).eq("title", episodeTitle);

      const { data, error } = await scopedUpdateQuery.select("id");

      if (error) {
        console.error("❌ EPISODE URL UPDATE ERROR:", episodeTitle, error.message);
      } else if (!data || data.length === 0) {
        console.error("❌ EPISODE URL UPDATE 0 ROW:", episodeTitle);
      } else {
        console.log("✅ EPISODE URL UPDATED:", episodeTitle);
      }
    }
  });

  // 프로그램 이미지 다운로드 (한 번만)
  if (programImage) {
    const programImagePath = path.join(
      baseDir,
      `${sanitizeFileName(programTitle)}.webp`,
    );
    downloadTasks.push(
      (async () => {
        await downloadAndCompressImageFromUrlToTargetWebp(
          programImage,
          programImagePath,
        );

        if (!uploadToR2) {
          return;
        }

        const programImageKey = `${r2TestPrefix}/${countryPrefix}-episodes-audio/program/${safeProgramTitle}/${safeProgramTitle}.webp`;
        const programImageUrl = await uploadLocalFileToR2(
          programImagePath,
          programImageKey,
        );
        console.log("☁️ R2 프로그램 이미지 업로드:", programImageKey, "->", programImageUrl);

        const { data, error } = await supabase
          .from(PROGRAMS_TABLE)
          .update({ img_url: programImageUrl })
          .eq("id", programId)
          .select("id");

        if (error) {
          console.error("❌ PROGRAM IMAGE URL UPDATE ERROR:", programTitle, error.message);
        } else if (!data || data.length === 0) {
          const { data: fallbackData, error: fallbackError } = await supabase
            .from(PROGRAMS_TABLE)
            .update({ img_url: programImageUrl })
            .eq("title", programTitle)
            .select("id");

          if (fallbackError) {
            console.error(
              "❌ PROGRAM IMAGE URL UPDATE FALLBACK ERROR:",
              programTitle,
              fallbackError.message,
            );
          } else if (!fallbackData || fallbackData.length === 0) {
            console.error("❌ PROGRAM IMAGE URL UPDATE 0 ROW:", programTitle);
          } else {
            console.log("✅ PROGRAM IMAGE URL UPDATED (fallback):", programTitle);
          }
        } else {
          console.log("✅ PROGRAM IMAGE URL UPDATED:", programTitle);
        }
      })(),
    );
  }

  const results = await Promise.allSettled(downloadTasks);
  for (const result of results) {
    if (result.status === "rejected") {
      console.error("❌ DOWNLOAD/UPLOAD TASK FAILED:", result.reason);
    }
  }
}

/* =========================================================
   DB에서 에피소드 조회 및 다운로드
========================================================= */
export async function downloadEpisodesFromDb(
  programId: number,
  country: string,
  programTitle: string,
  programImage: string | null,
  downloadLimit: number,
) {
  const baseDir = path.join(
    process.cwd(),
    "downloads_compress",
    sanitizeFileName(programTitle),
  );

  let dbEpisodesQuery = supabase
    .from(EPISODES_TABLE)
    .select("id,title,audio_file,img_url,date")
    .eq("program_id", programId)
    .order("date", { ascending: false });

  if (downloadLimit > 0) {
    dbEpisodesQuery = dbEpisodesQuery.limit(downloadLimit);
  }

  const { data: dbEpisodes, error: dbEpisodesError } = await dbEpisodesQuery;

  if (dbEpisodesError) {
    console.error(
      "❌ DB EPISODES DOWNLOAD ERROR:",
      programTitle,
      dbEpisodesError.message,
    );
    return;
  }

  await downloadEpisodeFiles(
    baseDir,
    programId,
    country,
    dbEpisodes ?? [],
    programImage,
    programTitle,
  );
}

/* =========================================================
   오디오 용량 압축 (권장: mp3 64k mono)
========================================================= */
export async function compressAudioToRecommendedMp3(
  inputPath: string,
  outputPath?: string,
) {
  if (!fs.existsSync(inputPath)) {
    throw new Error(`Input audio not found: ${inputPath}`);
  }

  const ext = path.extname(inputPath);
  const defaultOutput = inputPath.replace(new RegExp(`${ext}$`), ".compressed.mp3");
  const targetPath = outputPath ?? defaultOutput;

  return new Promise<string>((resolve, reject) => {
    const ffmpeg = spawn(
      "ffmpeg",
      [
        "-y",
        "-i",
        inputPath,
        "-vn",
        "-ac",
        "1",
        "-b:a",
        "64k",
        "-ar",
        "44100",
        targetPath,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    let stderr = "";

    ffmpeg.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    ffmpeg.on("error", (error) => {
      reject(
        new Error(
          `Failed to start ffmpeg. Is ffmpeg installed and in PATH? (${error.message})`,
        ),
      );
    });

    ffmpeg.on("close", (code) => {
      if (code === 0) {
        resolve(targetPath);
        return;
      }

      reject(
        new Error(
          `ffmpeg compression failed (exit code: ${code ?? "unknown"}): ${stderr}`,
        ),
      );
    });
  });
}
