---
name: vertex-image-generation
description: Generate and edit images during chat via Google Cloud Vertex AI (Nano Banana 2.1, Gemini 3 Pro Image, Gemini 3.1 Flash-Lite Image) using the user's configured model, resolution, and ratio defaults in Vertex Config.
---

# Vertex AI Image Generation & Editing

Use the `vertex_generate_image` tool when the user asks to generate, draw, illustrate, design, visualize, or edit/remix images in conversation.

## Respect Configured Defaults

- Always leave `modelId`, `aspectRatio`, and `imageSize` omitted by default so the tool uses the active defaults configured by the user in **Vertex Config → Chat Image Generation** (`chatImage.modelId`, `chatImage.aspectRatio`, `chatImage.imageSize`, `chatImage.reasoningEffort`).
- Override `aspectRatio` (e.g. `16:9`, `9:16`, `1:1`, `4:3`, `3:4`, `21:9`), `imageSize` (`1K`, `2K`, `4K`), or `modelId` only when the user explicitly asks for a different framing, resolution tier, or model.

## Model Selection Guide (When Overriding)

- `gemini-nano-banana-2.1`: Balanced Vertex AI GA default for general image generation, typography/text rendering, multi-turn editing, and multi-image composition (up to 14 reference images).
- `gemini-3-pro-image`: Flagship studio quality with deeper visual reasoning for complex compositions and 4K assets.
- `gemini-3.1-flash-lite-image`: Fast, low-cost generation for quick drafts and rapid exploration.

## Prompt Craft & Iterative Editing

1. Write clear, descriptive visual prompts specifying subject, scene/setting, lighting, camera angle or medium, style, and color palette.
2. For follow-up edits ("make the sky sunset", "change the jacket to navy blue", "combine these two characters"):
   - Pass the `id` returned by the previous `vertex_generate_image` call in `referenceImageIds`, OR pass local file paths in `referencePaths` (up to 14 combined reference images).
   - Describe both what to change and what visual identity/layout elements to preserve.
3. Do not call `vertex_generate_image` repeatedly for trivial variations unless the user asks for multiple options or an inspection reveals a clear visual flaw.

## Delivering Results

- Every generated image is persisted automatically to the local **Vertex 生图** (`Vertex Images`) gallery under `$DSH_HOME/storages/dsh-vertex/images/`.
- When the current chat model supports vision input, inspect the returned `ImageBlock` to verify composition, prompt adherence, and legible text before responding.
- Include the exact clickable markdown link returned by the tool (e.g. `[fileName](file:///...)`) in your final reply so the user can open the file directly, and never invent file paths, dimensions, or costs not present in tool output.
