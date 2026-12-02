/**
 * DSH chat tool (`vertex_generate_image`) and built-in agent skill
 * (`vertex-image-generation`) bridging normal DSH chat models to Vertex AI
 * native image generation using live sidebar/settings options.
 *
 * @module dsh-vertex/chat-image-tool
 */

import { existsSync, readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import type { AttachmentId, AttachmentStore, ImageMediaType } from '@deepseek-ai/dsh-attachment';
import type { FileSystem } from '@deepseek-ai/dsh-fs';
import type LlmRuntime from '@deepseek-ai/dsh-llm';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { SkillRegistry } from '@deepseek-ai/dsh-skill';
import { defineTool, type ToolDefinition, type ToolExecution, type ToolRunContext } from '@deepseek-ai/dsh-tools';
import { brandString } from '@deepseek-ai/dsh-brand';
import type { ResolvedVertexAuth } from './auth.ts';
import type { ResolvedVertexConfig } from './config.ts';
import type { VertexImageStore } from './images.ts';
import type { ProxyTransportManager, ResolvedProxyPolicy } from './proxy.ts';
import {
  DEFAULT_CHAT_IMAGE_MODEL,
  VERTEX_ASPECT_RATIOS,
  VERTEX_CHAT_IMAGE_TOOL_NAME,
  VERTEX_IMAGE_SIZES,
  VERTEX_IMAGE_SKILL_NAME,
  type VertexGeneratedImageRecord,
  type VertexGenerateImageRequest,
  type VertexGenerateImageResponse,
  type VertexReasoningEffort,
} from './shared.ts';
import { generateVertexImages } from './transports.ts';
import type { RecordVertexUsageInput } from './usage.ts';

const MAX_TOOL_REFERENCE_IMAGES = 14;
const MAX_REFERENCE_FILE_BYTES = 20 * 1024 * 1024;
const DATA_URL_RE = /^data:([^;,]+);base64,(.+)$/s;

export const VERTEX_IMAGE_SKILL_DESCRIPTION =
  'Generate and edit images during chat via Google Cloud Vertex AI (Nano Banana 2.1, Gemini 3 Pro Image, 3.1 Flash-Lite Image) using the model and resolution options configured in Vertex Config.';

export const VERTEX_IMAGE_SKILL_WHEN_TO_USE =
  'Use when the user asks to generate, draw, illustrate, design, visualize, or edit/remix an image during a conversation.';

export const VERTEX_IMAGE_SKILL_MARKDOWN = `# Vertex AI Image Generation & Editing

Use the \`${VERTEX_CHAT_IMAGE_TOOL_NAME}\` tool when the user asks to generate, draw, illustrate, design, visualize, or edit/remix images in conversation.

## Respect Configured Defaults

- Always leave \`modelId\`, \`aspectRatio\`, and \`imageSize\` omitted by default so the tool uses the active defaults configured by the user in **Vertex Config → Chat Image Generation** (\`chatImage.modelId\`, \`chatImage.aspectRatio\`, \`chatImage.imageSize\`, \`chatImage.reasoningEffort\`).
- Override \`aspectRatio\` (e.g. \`16:9\`, \`9:16\`, \`1:1\`, \`4:3\`, \`3:4\`, \`21:9\`), \`imageSize\` (\`1K\`, \`2K\`, \`4K\`), or \`modelId\` only when the user explicitly asks for a different framing, resolution tier, or model.

## Model Selection Guide (When Overriding)

- \`gemini-nano-banana-2.1\`: Balanced Vertex AI GA default for general image generation, typography/text rendering, multi-turn editing, and multi-image composition (up to 14 reference images).
- \`gemini-3-pro-image\`: Flagship studio quality with deeper visual reasoning for complex compositions and 4K assets.
- \`gemini-3.1-flash-lite-image\`: Fast, low-cost generation for quick drafts and rapid exploration.

## Prompt Craft & Iterative Editing

1. Write clear, descriptive visual prompts specifying subject, scene/setting, lighting, camera angle or medium, style, and color palette.
2. For follow-up edits ("make the sky sunset", "change the jacket to navy blue", "combine these two characters"):
   - Pass the \`id\` returned by the previous \`${VERTEX_CHAT_IMAGE_TOOL_NAME}\` call in \`referenceImageIds\`, OR pass local file paths in \`referencePaths\` (up to 14 combined reference images).
   - Describe both what to change and what visual identity/layout elements to preserve.
3. Do not call \`${VERTEX_CHAT_IMAGE_TOOL_NAME}\` repeatedly for trivial variations unless the user asks for multiple options or an inspection reveals a clear visual flaw.

## Delivering Results

- Every generated image is persisted automatically to the local **Vertex 生图** (\`Vertex Images\`) gallery under \`$DSH_HOME/storages/dsh-vertex/images/\`.
- When the current chat model supports vision input, inspect the returned image block to verify composition, prompt adherence, and legible text before responding.
- Include the exact clickable markdown link returned by the tool (e.g. \`[fileName](file:///...)\`) in your final reply so the user can open the file directly, and never invent file paths, dimensions, or costs not present in tool output.
`;

export interface VertexImageServiceDeps {
  ctx: Context;
  getConfig: () => ResolvedVertexConfig;
  getProxyPolicy: (config: ResolvedVertexConfig) => ResolvedProxyPolicy;
  resolveAuth: (
    config: ResolvedVertexConfig,
    proxyPolicy: ResolvedProxyPolicy,
    signal?: AbortSignal,
  ) => Promise<ResolvedVertexAuth>;
  transport: ProxyTransportManager;
  imageStore: VertexImageStore;
  onUsageRecord?: (entry: RecordVertexUsageInput) => Promise<unknown> | unknown;
}

function sniffImageMediaType(bytes: Uint8Array, pathHint?: string): ImageMediaType | undefined {
  if (bytes.byteLength >= 8 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) {
    return 'image/png';
  }
  if (bytes.byteLength >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
    return 'image/jpeg';
  }
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 71 &&
    bytes[1] === 73 &&
    bytes[2] === 70 &&
    bytes[3] === 56 &&
    (bytes[4] === 55 || bytes[4] === 57) &&
    bytes[5] === 97
  ) {
    return 'image/gif';
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 82 &&
    bytes[1] === 73 &&
    bytes[2] === 70 &&
    bytes[3] === 70 &&
    bytes[8] === 87 &&
    bytes[9] === 69 &&
    bytes[10] === 66 &&
    bytes[11] === 80
  ) {
    return 'image/webp';
  }
  const ext = pathHint ? extname(pathHint).toLowerCase() : '';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return undefined;
}

function toFileUri(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/ /g, '%20');
  return `file:///${normalized}`;
}

async function isImageCapableRoute(ctx: Context, exec: ToolRunContext): Promise<boolean> {
  const llm = ctx.get('llm') as LlmRuntime | undefined;
  const routed = exec.agent?.session?.requestHeader?.()?.config;
  const provider = routed?.provider ?? exec.agent?.options?.provider;
  const model = routed?.model ?? exec.agent?.options?.model;
  if (!llm || !provider || !model) return false;
  try {
    const info = await llm.resolveModelInfo(provider, model, exec.signal);
    return info.inputModalities?.includes('image') ?? false;
  } catch {
    return false;
  }
}

/**
 * Shared Vertex image generation + usage accounting helper used by BOTH the
 * Image Studio HTTP endpoint and the `vertex_generate_image` chat tool.
 */
export async function executeAndRecordVertexImageGeneration(
  deps: VertexImageServiceDeps,
  request: VertexGenerateImageRequest,
  signal?: AbortSignal,
): Promise<VertexGenerateImageResponse> {
  const cfg = deps.getConfig();
  const policy = deps.getProxyPolicy(cfg);
  const requestedId = request.modelId?.trim();
  const modelId = requestedId || cfg.chatImage.modelId || DEFAULT_CHAT_IMAGE_MODEL;
  const modelCfg = cfg.models.find((m) => m.id === modelId);

  const result = await generateVertexImages({
    config: cfg,
    resolveAuth: (sig) => deps.resolveAuth(cfg, policy, sig),
    transport: deps.transport,
    proxyPolicy: policy,
    ...(modelCfg ? { modelConfig: modelCfg } : {}),
    request: {
      ...request,
      modelId,
    },
    onSaveGeneratedImage: (img) => deps.imageStore.saveImage(img),
    ...(signal ? { signal } : {}),
  });

  if (deps.onUsageRecord) {
    Promise.resolve(
      deps.onUsageRecord({
        provider: cfg.providerId,
        model: result.model,
        apiMode: 'generate-content',
        authMethod: result.authMethod || cfg.authMode,
        location: cfg.location,
        proxyUsed: result.proxyUsed || 'direct',
        ...(result.usage
          ? {
              inputTokens: result.usage.inputTokens,
              outputTokens: result.usage.outputTokens,
              ...(result.usage.reasoningTokens !== undefined
                ? { reasoningTokens: result.usage.reasoningTokens }
                : {}),
              ...(result.usage.imageOutputTokens !== undefined
                ? { imageOutputTokens: result.usage.imageOutputTokens }
                : {}),
              ...(result.usage.cacheReadTokens !== undefined
                ? { cacheReadTokens: result.usage.cacheReadTokens }
                : {}),
              ...(result.usage.totalTokens !== undefined ? { totalTokens: result.usage.totalTokens } : {}),
            }
          : {}),
        latencyMs: result.latencyMs,
        ok: result.ok,
        ...(result.error ? { errorCode: 'IMAGE_GEN_FAILED', errorMessage: result.error } : {}),
      }),
    ).catch(() => {});
  }

  return result;
}

async function resolveReferenceImages(
  deps: VertexImageServiceDeps,
  args: { referenceImageIds?: string[]; referencePaths?: string[] },
  exec: ToolRunContext,
): Promise<Array<{ dataUrl: string; mediaType: string; name: string }>> {
  const out: Array<{ dataUrl: string; mediaType: string; name: string }> = [];

  for (const rawId of args.referenceImageIds ?? []) {
    const id = rawId.trim();
    if (!id) continue;
    if (out.length >= MAX_TOOL_REFERENCE_IMAGES) {
      throw new Error(`At most ${MAX_TOOL_REFERENCE_IMAGES} combined reference images are supported per call.`);
    }
    const found = await deps.imageStore.readImageDataUrl(id);
    if (!found) {
      throw new Error(`Reference image id "${id}" was not found in the Vertex image gallery.`);
    }
    out.push({
      dataUrl: found.dataUrl,
      mediaType: found.record.mediaType,
      name: found.record.fileName,
    });
  }

  const fs = deps.ctx.get('fs') as FileSystem | undefined;
  const cwd = exec.agent?.session?.header?.cwd;

  for (const rawPath of args.referencePaths ?? []) {
    const refPath = rawPath.trim();
    if (!refPath) continue;
    if (out.length >= MAX_TOOL_REFERENCE_IMAGES) {
      throw new Error(`At most ${MAX_TOOL_REFERENCE_IMAGES} combined reference images are supported per call.`);
    }

    // 1. Check gallery-owned file paths safely without leaving workspace sandbox rules
    const galleryHit = await deps.imageStore.readImageDataUrlByPath(refPath);
    if (galleryHit) {
      out.push({
        dataUrl: galleryHit.dataUrl,
        mediaType: galleryHit.record.mediaType,
        name: galleryHit.record.fileName,
      });
      continue;
    }

    // 2. Otherwise require mounted DSH filesystem service (`ctx.fs`) for workspace/sandbox files
    if (!fs) {
      throw new Error(`Cannot read reference image "${refPath}": DSH filesystem service (ctx.fs) is unavailable.`);
    }
    const target = await fs.resolve(refPath, {
      ...(cwd ? { cwd } : {}),
      signal: exec.signal,
    });
    const bytes = await fs.readBytes(target, exec.signal, MAX_REFERENCE_FILE_BYTES);
    const mediaType = sniffImageMediaType(bytes, refPath);
    if (!mediaType) {
      throw new Error(
        `Reference file "${refPath}" is not a supported PNG, JPEG, WebP, or GIF image.`,
      );
    }
    out.push({
      dataUrl: `data:${mediaType};base64,${Buffer.from(bytes).toString('base64')}`,
      mediaType,
      name: target.displayPath,
    });
  }

  return out;
}

const IMAGE_ATTACHMENT_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string' as const, required: true as const },
    mediaType: {
      type: 'string' as const,
      required: true as const,
      enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const,
    },
    bytes: { type: 'integer' as const, required: true as const },
    width: { type: 'integer' as const, required: true as const },
    height: { type: 'integer' as const, required: true as const },
    name: { type: 'string' as const },
  },
};

export function createVertexChatImageTool(deps: VertexImageServiceDeps): ToolDefinition {
  return defineTool({
    name: VERTEX_CHAT_IMAGE_TOOL_NAME,
    description:
      'Generate or edit images using Google Cloud Vertex AI (Gemini Nano Banana 2.1, Gemini 3 Pro Image, 3.1 Flash-Lite Image). Automatically uses the model, aspect ratio, resolution, and reasoning settings configured in Vertex Config unless explicitly overridden.',
    parameters: {
      prompt: {
        type: 'string',
        required: true,
        description:
          'Detailed description of the image to generate, or explicit editing instructions when transforming reference images.',
      },
      aspectRatio: {
        type: 'string',
        enum: VERTEX_ASPECT_RATIOS,
        description:
          'Optional aspect ratio override (defaults to user sidebar Vertex Config chatImage.aspectRatio).',
      },
      imageSize: {
        type: 'string',
        enum: VERTEX_IMAGE_SIZES,
        description:
          'Optional output resolution tier ("auto", "1K", "2K", "4K"; defaults to Vertex Config chatImage.imageSize).',
      },
      modelId: {
        type: 'string',
        description:
          'Optional Vertex image model override (e.g. "gemini-nano-banana-2.1", "gemini-3-pro-image", "gemini-3.1-flash-lite-image"). Omit to use user configured default.',
      },
      reasoningEffort: {
        type: 'string',
        enum: ['off', 'minimal', 'low', 'medium', 'high'] as const,
        description: 'Optional thinking depth override for image generation models.',
      },
      referenceImageIds: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional gallery image IDs returned by prior vertex_generate_image calls for multi-turn iterative editing.',
      },
      referencePaths: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional local image file paths (workspace paths or saved gallery paths, up to 14 combined references).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          model: { type: 'string', required: true },
          aspectRatio: { type: 'string' },
          imageSize: { type: 'string' },
          text: { type: 'string' },
          latencyMs: { type: 'integer', required: true },
          estimatedCostUsd: { type: 'number' },
          summary: { type: 'string', required: true },
          images: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                fileName: { type: 'string', required: true },
                filePath: { type: 'string', required: true },
                fileUri: { type: 'string', required: true },
                mediaType: { type: 'string', required: true },
                bytes: { type: 'integer', required: true },
                attachment: IMAGE_ATTACHMENT_SCHEMA,
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const blocks: ContentBlock[] = [{ type: 'text', text: value.summary }];
        for (const img of value.images) {
          if (img.attachment) {
            blocks.push({
              type: 'image',
              attachment: {
                attachmentId: brandString<AttachmentId>(img.attachment.attachmentId),
                mediaType: img.attachment.mediaType,
                bytes: img.attachment.bytes,
                width: img.attachment.width,
                height: img.attachment.height,
                ...(img.attachment.name ? { name: img.attachment.name } : {}),
              },
            });
          }
        }
        return blocks;
      },
    },
    async execute(args, exec) {
      const cleanPrompt = args.prompt.trim();
      if (!cleanPrompt) {
        throw new Error('vertex_generate_image requires a non-empty prompt.');
      }

      const cfg = deps.getConfig();
      if (!cfg.enabled || !cfg.chatImage.enabled) {
        throw new Error(
          'Vertex chat image generation is currently disabled in Vertex Config. Enable it in the sidebar settings first.',
        );
      }

      const referenceImages = await resolveReferenceImages(
        deps,
        {
          referenceImageIds: args.referenceImageIds,
          referencePaths: args.referencePaths,
        },
        exec,
      );

      const resolvedModel = args.modelId?.trim() || cfg.chatImage.modelId || DEFAULT_CHAT_IMAGE_MODEL;
      const resolvedAspectRatio = args.aspectRatio?.trim() || cfg.chatImage.aspectRatio;
      const resolvedImageSize = args.imageSize?.trim() || cfg.chatImage.imageSize;
      const resolvedReasoning =
        (args.reasoningEffort as VertexReasoningEffort | undefined) ?? cfg.chatImage.reasoningEffort;

      const result = await executeAndRecordVertexImageGeneration(
        deps,
        {
          modelId: resolvedModel,
          prompt: cleanPrompt,
          ...(resolvedAspectRatio ? { aspectRatio: resolvedAspectRatio } : {}),
          ...(resolvedImageSize ? { imageSize: resolvedImageSize } : {}),
          ...(resolvedReasoning ? { reasoningEffort: resolvedReasoning } : {}),
          ...(referenceImages.length > 0 ? { referenceImages } : {}),
        },
        exec.signal,
      );

      if (!result.ok || result.images.length === 0) {
        throw new Error(result.error || 'Vertex image generation returned no images.');
      }

      const attachments = deps.ctx.get('attachments') as AttachmentStore | undefined;
      const canInlineImage = attachments !== undefined && (await isImageCapableRoute(deps.ctx, exec));

      const outImages: Array<{
        id: string;
        fileName: string;
        filePath: string;
        fileUri: string;
        mediaType: string;
        bytes: number;
        attachment?: {
          attachmentId: string;
          mediaType: ImageMediaType;
          bytes: number;
          width: number;
          height: number;
          name?: string;
        };
      }> = [];

      for (const rec of result.images) {
        let attachmentMeta:
          | {
              attachmentId: string;
              mediaType: ImageMediaType;
              bytes: number;
              width: number;
              height: number;
              name?: string;
            }
          | undefined;

        if (canInlineImage && attachments && rec.dataUrl) {
          const match = DATA_URL_RE.exec(rec.dataUrl);
          if (match) {
            try {
              const rawBytes = new Uint8Array(Buffer.from(match[2], 'base64'));
              if (rawBytes.byteLength > 0) {
                const ref = await attachments.saveImage({
                  data: rawBytes,
                  mediaType: rec.mediaType,
                  name: rec.fileName,
                });
                attachmentMeta = {
                  attachmentId: String(ref.attachmentId),
                  mediaType: ref.mediaType,
                  bytes: ref.bytes,
                  width: ref.width,
                  height: ref.height,
                  ...(ref.name ? { name: ref.name } : {}),
                };
              }
            } catch {
              // Fall back cleanly to path-only metadata if attachment storage refuses dimensions/limits
            }
          }
        }

        outImages.push({
          id: rec.id,
          fileName: rec.fileName,
          filePath: rec.filePath,
          fileUri: toFileUri(rec.filePath),
          mediaType: rec.mediaType,
          bytes: rec.bytes,
          ...(attachmentMeta ? { attachment: attachmentMeta } : {}),
        });
      }

      const effectiveRatio = result.images[0]?.aspectRatio ?? (resolvedAspectRatio !== 'auto' ? resolvedAspectRatio : undefined);
      const effectiveSize = result.images[0]?.imageSize ?? (resolvedImageSize !== 'auto' ? resolvedImageSize : undefined);
      const specSummary = [result.model, effectiveRatio, effectiveSize].filter(Boolean).join(' · ');
      const costSummary =
        result.usage?.estimatedCostUsd !== undefined ? ` · ~$${result.usage.estimatedCostUsd.toFixed(4)}` : '';
      const links = outImages.map((img) => `- [${img.fileName}](${img.fileUri}) (id: \`${img.id}\`, path: \`${img.filePath}\`)`).join('\n');
      const modelNote = result.text ? `\n\nModel notes: ${result.text}` : '';
      const visionNote = canInlineImage
        ? ''
        : '\n\n(Active chat model is text-only, so inline pixels were omitted; share the file link above with the user.)';
      const summary = `Generated ${outImages.length} image(s) using ${specSummary} in ${(result.latencyMs / 1000).toFixed(2)}s${costSummary}:\n${links}${modelNote}${visionNote}`;

      return {
        model: result.model,
        ...(effectiveRatio ? { aspectRatio: effectiveRatio } : {}),
        ...(effectiveSize ? { imageSize: effectiveSize } : {}),
        ...(result.text ? { text: result.text } : {}),
        latencyMs: result.latencyMs,
        ...(result.usage?.estimatedCostUsd !== undefined ? { estimatedCostUsd: result.usage.estimatedCostUsd } : {}),
        summary,
        images: outImages,
      };
    },
    presentCall(args) {
      const cleanPrompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      const preview = cleanPrompt.length > 64 ? `${cleanPrompt.slice(0, 61)}...` : cleanPrompt;
      return {
        card: 'generic',
        title: preview ? `Generate image: ${preview}` : 'Generate image (Vertex AI)',
        kind: 'other',
        rawInput: {
          ...(args.modelId ? { modelId: args.modelId } : {}),
          ...(args.aspectRatio ? { aspectRatio: args.aspectRatio } : {}),
          ...(args.imageSize ? { imageSize: args.imageSize } : {}),
          prompt: cleanPrompt,
        },
      };
    },
    presentResult(_args, result) {
      if (result.isError) return undefined;
      return {
        card: 'generic',
        title: 'Vertex AI Image Generated',
        content: result.content,
      };
    },
  });
}

function loadSkillContent(): { content: string; skillDir?: string } {
  try {
    const skillDir = fileURLToPath(new URL('../skill/', import.meta.url));
    const mdPath = fileURLToPath(new URL('../skill/SKILL.md', import.meta.url));
    if (existsSync(mdPath)) {
      const raw = readFileSync(mdPath, 'utf8');
      // Strip YAML frontmatter when registering via runtime `ctx.skills.register()`
      const stripped = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim();
      if (stripped) {
        return { content: stripped, ...(existsSync(skillDir) ? { skillDir } : {}) };
      }
    }
    return {
      content: VERTEX_IMAGE_SKILL_MARKDOWN,
      ...(existsSync(skillDir) ? { skillDir } : {}),
    };
  } catch {
    return { content: VERTEX_IMAGE_SKILL_MARKDOWN };
  }
}

function registerSkillOnRegistry(skills: SkillRegistry | undefined): () => void {
  if (!skills || typeof skills.register !== 'function') return () => {};
  const { content, skillDir } = loadSkillContent();
  return skills.register({
    name: VERTEX_IMAGE_SKILL_NAME,
    description: VERTEX_IMAGE_SKILL_DESCRIPTION,
    whenToUse: VERTEX_IMAGE_SKILL_WHEN_TO_USE,
    content,
    source: 'bundled',
    provider: 'dsh-vertex',
    invocation: {
      modelInvocable: true,
      userInvocable: true,
    },
    ...(skillDir ? { resourceBase: { kind: 'directory' as const, path: skillDir } } : {}),
  });
}

/**
 * Install global + agent-scoped `vertex-image-generation` skill registration,
 * following DSH's `agent/created` & `agents.list()` scoping rules.
 */
export function registerVertexImageSkillScope(ctx: Context): () => void {
  let active = true;
  const agentRegistrations = new Map<object, () => void>();
  let globalDisposer = registerSkillOnRegistry(ctx.get('skills') as SkillRegistry | undefined);

  const registerForAgent = (agent: { ctx?: Context } | undefined) => {
    if (!active || !agent || typeof agent !== 'object' || agentRegistrations.has(agent)) return;
    const agentSkills = agent.ctx?.get('skills') as SkillRegistry | undefined;
    if (!agentSkills) return;
    agentRegistrations.set(agent, registerSkillOnRegistry(agentSkills));
  };

  let stopCreated: (() => void) | undefined;
  let stopDisposed: (() => void) | undefined;
  if (typeof ctx.on === 'function') {
    stopCreated = (ctx.on as (ev: string, cb: (payload: { agent?: { ctx?: Context } }) => void) => () => void)(
      'agent/created',
      (payload) => registerForAgent(payload?.agent),
    );
    stopDisposed = (ctx.on as (ev: string, cb: (payload: { agent?: { ctx?: Context } }) => void) => () => void)(
      'agent/disposed',
      (payload) => {
        if (!payload?.agent) return;
        const dispose = agentRegistrations.get(payload.agent);
        agentRegistrations.delete(payload.agent);
        dispose?.();
      },
    );
  }

  const agentsSvc = ctx.get('agents') as { list?: () => Iterable<{ ctx?: Context }> } | undefined;
  if (agentsSvc && typeof agentsSvc.list === 'function') {
    for (const agent of agentsSvc.list()) {
      registerForAgent(agent);
    }
  }

  return () => {
    if (!active) return;
    active = false;
    try {
      stopDisposed?.();
    } catch {
      // ignore listener detach failure
    }
    try {
      stopCreated?.();
    } catch {
      // ignore listener detach failure
    }
    for (const dispose of [...agentRegistrations.values()].reverse()) {
      try {
        dispose();
      } catch {
        // ignore scoped skill disposal failure
      }
    }
    agentRegistrations.clear();
    try {
      globalDisposer();
      globalDisposer = () => {};
    } catch {
      // ignore global skill disposal failure
    }
  };
}

export type { ToolDefinition, ToolExecution };
