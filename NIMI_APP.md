# Drawnix

Drawnix is an open-source, all-in-one infinite whiteboard built on the Plait framework and adapted for Nimi Desktop and Hosted Web. Create mind maps, flowcharts, freehand sketches, shapes, arrows, and images—then generate mind maps, flowcharts, node expansions, or optional board illustrations with Nimi AI and archive named boards to your Nimi PC.

## First steps

1. Open Drawnix to start drawing on the infinite canvas immediately—no sign-in is required for Guest Preview. Use the top creation toolbar to draw mind maps (`M`), flowcharts and shapes (`R`, `O`), arrows (`A`), text (`T`), freehand strokes (`P`), or import Markdown/Mermaid diagrams via **Extra Tools**.
2. Click the **Nimi AI** button in the creation toolbar (or open **App Menu -> Nimi AI Canvas Assistant**) to open the AI assistant:
   - **Mind Map**: Enter a topic or paste notes, or use your currently selected canvas nodes to expand/summarize, stream a structured Markdown mind map, preview it, and click **Insert to Board** to convert and place it natively onto the Plait canvas.
   - **Flowchart**: Describe a workflow or architecture, stream a Mermaid flowchart, preview the rendered diagram, and click **Insert to Board**.
   - **Illustration (optional)**: Describe visual artwork, generate an image using the optional `illustration` slot, and insert it directly onto the canvas (or download as PNG).
3. Open **App Menu -> Nimi PC Saved Boards** to save named snapshots of your current board to your Nimi PC, browse and reload saved boards across sessions, or delete old snapshots.
4. Export your canvas at any time as `.drawnix` JSON, PNG, or SVG from **App Menu**.

## Models and configuration

AI routing and credentials are managed entirely by Nimi Center on your Nimi PC. Drawnix never asks for or stores third-party AI API keys.

- **AI Mind Map & Flowchart Generator (`main`, required for text AI actions):** Streams Markdown mind maps, Mermaid flowcharts, and node expansion/summarization results.
- **AI Board Illustration (`illustration`, optional):** Generates visual illustrations (`image.generate`) that can be inserted directly onto the board or downloaded. Leave unset if you only use text-based diagram generation.

## Data handling and storage

- **Guest Preview (before connecting Nimi):** Your active canvas, tool state, and preferences are auto-saved locally in your browser via `localforage` (IndexedDB / `localStorage`) and remain strictly on your device. Nothing is sent to your Nimi PC until you connect and save explicitly.
- **Nimi PC Saved Boards (when connected):** Saving a board writes to Nimi Runtime managed storage (`scope.client.storage`) under your connected Nimi account. Boards within the JSON size budget are stored in JSON storage (`drawnix/v1/boards/<id>.json`), while larger boards (such as boards containing embedded images over 200 KiB) automatically spill to Runtime `storage.assets` with SHA-256 integrity verification and an atomic index (`drawnix/v1/boards-index.json`).
- **Strict guest-draft isolation:** Local guest boards are never silently merged into an authenticated Nimi PC account. When you connect while a non-empty local guest board exists, Drawnix offers an explicit one-time option to save that guest board into your Nimi PC Saved Boards—or keep it local.
- **Disconnect, revocation, or sign-out:** Active AI text streams and illustration jobs are cancelled immediately, authenticated Nimi PC Saved Boards listings and caches are cleared, and unconfirmed saves are clearly indicated as local-only rather than saved to Nimi PC.

## Known limitations

- **Separate Desktop and Web partitions:** Nimi Desktop (`managed-web`) and Hosted Web (`web`) maintain separate Runtime storage partitions. Use `.drawnix` file export/import from **App Menu** to transfer boards manually between partitions or upstream Drawnix.
- **Foreground AI generation:** Streaming diagram generation and illustration jobs run in the active session and can be cancelled at any time; closing or reloading the page cancels in-flight jobs.
- **Mermaid syntax coverage:** Drawnix natively converts Mermaid flowcharts, sequence diagrams, and class diagrams into editable Plait elements; other Mermaid diagram types render via Drawnix's fallback image conversion when supported by Mermaid.

## Help and source

- Nimi adaptation repository: https://github.com/nimiplatform/drawnix
- Issue tracker and support: https://github.com/nimiplatform/drawnix/issues
- Upstream Drawnix project (MIT): https://github.com/plait-board/drawnix
