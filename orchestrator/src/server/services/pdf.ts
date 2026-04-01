/**
 * Service for generating PDF resumes from tailored Reactive Resume data.
 */

import { existsSync } from "node:fs";
import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { logger } from "@infra/logger";
import { getSetting } from "@server/repositories/settings";
import { settingsRegistry } from "@shared/settings-registry";
import type { PdfRenderer } from "@shared/types";
import { getDataDir } from "../config/dataDir";
import { renderResumePdf } from "./resume-renderer";
import {
  deleteResume as deleteRxResume,
  exportResumePdf as exportRxResumePdf,
  getResume as getRxResume,
  importResume as importRxResume,
  prepareTailoredResumeForPdf,
} from "./rxresume";
import { getConfiguredRxResumeBaseResumeId } from "./rxresume/baseResumeId";

const OUTPUT_DIR = join(getDataDir(), "pdfs");

export interface PdfResult {
  success: boolean;
  pdfPath?: string;
  error?: string;
}

export interface TailoredPdfContent {
  summary?: string | null;
  headline?: string | null;
  skills?: Array<{ name: string; keywords: string[] }> | null;
}

export interface GeneratePdfOptions {
  tracerLinksEnabled?: boolean;
  requestOrigin?: string | null;
  tracerCompanyName?: string | null;
}

async function resolvePdfRenderer(): Promise<PdfRenderer> {
  const storedValue = await getSetting("pdfRenderer");
  return (
    settingsRegistry.pdfRenderer.parse(storedValue ?? undefined) ??
    settingsRegistry.pdfRenderer.default()
  );
}

function normalizeRxResumeBaseUrl(baseUrl: string): string {
  let normalized = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  if (normalized.endsWith("/api/openapi")) {
    normalized = normalized.slice(0, -12);
  } else if (normalized.endsWith("/api")) {
    normalized = normalized.slice(0, -4);
  }
  return normalized;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

async function resolveRxResumePdfDownloadUrl(downloadUrl: string): Promise<{
  url: string;
  rewritten: boolean;
}> {
  const configuredBaseUrl =
    (await getSetting("rxresumeUrl"))?.trim() || process.env.RXRESUME_URL || "";

  if (!configuredBaseUrl) {
    return { url: downloadUrl, rewritten: false };
  }

  try {
    const resolvedDownloadUrl = new URL(downloadUrl);
    const resolvedConfiguredBaseUrl = new URL(
      normalizeRxResumeBaseUrl(configuredBaseUrl),
    );

    if (!isLoopbackHostname(resolvedDownloadUrl.hostname)) {
      return { url: downloadUrl, rewritten: false };
    }

    if (
      resolvedDownloadUrl.protocol === resolvedConfiguredBaseUrl.protocol &&
      resolvedDownloadUrl.host === resolvedConfiguredBaseUrl.host
    ) {
      return { url: downloadUrl, rewritten: false };
    }

    resolvedDownloadUrl.protocol = resolvedConfiguredBaseUrl.protocol;
    resolvedDownloadUrl.host = resolvedConfiguredBaseUrl.host;

    return { url: resolvedDownloadUrl.toString(), rewritten: true };
  } catch {
    return { url: downloadUrl, rewritten: false };
  }
}

async function downloadRxResumePdf(
  url: string,
  outputPath: string,
): Promise<void> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `Reactive Resume PDF download failed with HTTP ${response.status}.`,
    );
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  await writeFile(outputPath, bytes);
}

async function renderRxResumePdf(args: {
  preparedResume: Awaited<ReturnType<typeof prepareTailoredResumeForPdf>>;
  outputPath: string;
  jobId: string;
}): Promise<void> {
  const { preparedResume, outputPath, jobId } = args;
  let importedResumeId: string | null = null;

  try {
    importedResumeId = await importRxResume(
      {
        name: `JobOps Tailored Resume ${jobId}`,
        data: preparedResume.data,
      },
      { mode: preparedResume.mode },
    );

    const downloadUrl = await exportRxResumePdf(importedResumeId, {
      mode: preparedResume.mode,
    });
    const resolvedDownload = await resolveRxResumePdfDownloadUrl(downloadUrl);
    if (resolvedDownload.rewritten) {
      logger.info("Rewriting Reactive Resume PDF download URL", {
        jobId,
        originalUrl: downloadUrl,
        resolvedUrl: resolvedDownload.url,
      });
    }
    await downloadRxResumePdf(resolvedDownload.url, outputPath);
  } finally {
    if (importedResumeId) {
      try {
        await deleteRxResume(importedResumeId, { mode: preparedResume.mode });
      } catch (error) {
        logger.warn("Failed to clean up temporary Reactive Resume PDF export", {
          jobId,
          importedResumeId,
          error,
        });
      }
    }
  }
}

/**
 * Generate a tailored PDF resume for a job using the configured resume source.
 *
 * Flow:
 * 1. Prepare resume data with tailored content and project selection
 * 2. Normalize the tailored resume into the renderer document model
 * 3. Render a PDF with the active renderer
 */
export async function generatePdf(
  jobId: string,
  tailoredContent: TailoredPdfContent,
  jobDescription: string,
  _baseResumePath?: string, // Deprecated: now always uses configured Reactive Resume base resume
  selectedProjectIds?: string | null,
  options?: GeneratePdfOptions,
): Promise<PdfResult> {
  let renderer: PdfRenderer | null = null;

  try {
    renderer = await resolvePdfRenderer();
    logger.info("Generating PDF resume", { jobId, renderer });

    // Ensure output directory exists
    if (!existsSync(OUTPUT_DIR)) {
      await mkdir(OUTPUT_DIR, { recursive: true });
    }

    const { resumeId: baseResumeId } =
      await getConfiguredRxResumeBaseResumeId();
    if (!baseResumeId) {
      throw new Error(
        "Base resume not configured. Please select a base resume from your Reactive Resume account in Settings.",
      );
    }
    const baseResume = await getRxResume(baseResumeId);
    if (!baseResume.data || typeof baseResume.data !== "object") {
      throw new Error("Reactive Resume base resume is empty or invalid.");
    }

    let preparedResume: Awaited<
      ReturnType<typeof prepareTailoredResumeForPdf>
    > | null = null;
    try {
      preparedResume = await prepareTailoredResumeForPdf({
        resumeData: baseResume.data,
        mode: baseResume.mode,
        tailoredContent,
        jobDescription,
        selectedProjectIds,
        jobId,
        tracerLinks: {
          enabled: Boolean(options?.tracerLinksEnabled),
          requestOrigin: options?.requestOrigin ?? null,
          companyName: options?.tracerCompanyName ?? null,
        },
      });
    } catch (err) {
      logger.warn("Resume tailoring step failed during PDF generation", {
        jobId,
        error: err,
      });
      throw err;
    }

    const outputPath = join(OUTPUT_DIR, `resume_${jobId}.pdf`);
    if (renderer === "latex") {
      await renderResumePdf({
        preparedResume,
        outputPath,
        jobId,
      });
    } else {
      await renderRxResumePdf({
        preparedResume,
        outputPath,
        jobId,
      });
    }

    logger.info("PDF generated successfully", { jobId, outputPath, renderer });
    return { success: true, pdfPath: outputPath };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    logger.error("PDF generation failed", { jobId, renderer, error });
    return { success: false, error: message };
  }
}

/**
 * Check if a PDF exists for a job.
 */
export async function pdfExists(jobId: string): Promise<boolean> {
  const pdfPath = join(OUTPUT_DIR, `resume_${jobId}.pdf`);
  try {
    await access(pdfPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Get the path to a job's PDF.
 */
export function getPdfPath(jobId: string): string {
  return join(OUTPUT_DIR, `resume_${jobId}.pdf`);
}
