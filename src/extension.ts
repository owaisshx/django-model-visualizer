import * as vscode from "vscode";

type RelationType = "ForeignKey" | "OneToOneField" | "ManyToManyField";

interface FieldDef {
  name: string;
  type: string;
  rawArgs: string;
  hasDbIndex: boolean;
  hasUnique: boolean;
  hasPrimaryKey: boolean;
}

interface RelationDef {
  from: string;
  to: string;
  field: string;
  type: RelationType;
}

interface ModelDef {
  name: string;
  app: string;
  filePath: string;
  fields: FieldDef[];
  relations: RelationDef[];
  metaBlock: string;
}

interface AnalysisResult {
  models: ModelDef[];
  warnings: string[];
  suggestions: string[];
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand("djangoModelVisualizer.openGraph", async () => {
      const result = await analyzeWorkspaceModels();
      if (!result || result.models.length === 0) {
        vscode.window.showWarningMessage("No Django models found in workspace.");
        return;
      }
      showGraphWebview(context, result);
    }),
    vscode.commands.registerCommand("djangoModelVisualizer.exportErDiagram", async () => {
      const result = await analyzeWorkspaceModels();
      if (!result || result.models.length === 0) {
        vscode.window.showWarningMessage("No Django models found in workspace.");
        return;
      }

      const erText = buildMermaidER(result.models);
      const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri;
      const defaultUri = wsRoot
        ? vscode.Uri.joinPath(wsRoot, "django-er-diagram.mmd")
        : vscode.Uri.file("django-er-diagram.mmd");

      const uri = await vscode.window.showSaveDialog({
        filters: {
          "Mermaid ER Diagram": ["mmd"],
          Markdown: ["md"]
        },
        saveLabel: "Export ER Diagram",
        defaultUri
      });

      if (!uri) {
        return;
      }

      await vscode.workspace.fs.writeFile(uri, Buffer.from(erText, "utf8"));
      vscode.window.showInformationMessage(`ER diagram exported: ${uri.fsPath}`);
    }),
    vscode.commands.registerCommand("djangoModelVisualizer.analyzePerformance", async () => {
      const result = await analyzeWorkspaceModels();
      if (!result || result.models.length === 0) {
        vscode.window.showWarningMessage("No Django models found in workspace.");
        return;
      }
      const lines = [
        "Django Model Performance Analysis",
        "",
        ...result.warnings.map((w) => `Warning: ${w}`),
        "",
        ...result.suggestions.map((s) => `Suggestion: ${s}`)
      ].join("\n");

      const doc = await vscode.workspace.openTextDocument({
        language: "markdown",
        content: "```text\n" + lines + "\n```"
      });
      await vscode.window.showTextDocument(doc, { preview: false });
    })
  );
}

export function deactivate(): void {}

async function analyzeWorkspaceModels(): Promise<AnalysisResult | null> {
  const files = await vscode.workspace.findFiles("**/models.py", "**/migrations/**");
  if (files.length === 0) {
    return null;
  }

  const models: ModelDef[] = [];
  for (const file of files) {
    const bytes = await vscode.workspace.fs.readFile(file);
    const text = Buffer.from(bytes).toString("utf8");
    const app = file.path.split("/").slice(-2, -1)[0] ?? "app";
    models.push(...parseModels(text, file.fsPath, app));
  }

  const analysis = buildPerformanceAnalysis(models);
  return {
    models,
    warnings: analysis.warnings,
    suggestions: analysis.suggestions
  };
}

function parseModels(content: string, filePath: string, app: string): ModelDef[] {
  const modelBlocks = extractModelBlocks(content);
  const models: ModelDef[] = [];

  for (const block of modelBlocks) {
    const fields: FieldDef[] = [];
    const relations: RelationDef[] = [];
    const lines = block.body.split(/\r?\n/);

    for (const line of lines) {
      const match = line.match(
        /^\s*([A-Za-z_]\w*)\s*=\s*models\.(ForeignKey|OneToOneField|ManyToManyField|[A-Za-z_]\w*)\((.*)\)\s*$/
      );
      if (!match) {
        continue;
      }

      const fieldName = match[1];
      const fieldType = match[2];
      const rawArgs = match[3];
      const hasDbIndex = /\bdb_index\s*=\s*True\b/.test(rawArgs);
      const hasUnique = /\bunique\s*=\s*True\b/.test(rawArgs);
      const hasPrimaryKey = /\bprimary_key\s*=\s*True\b/.test(rawArgs);

      fields.push({
        name: fieldName,
        type: fieldType,
        rawArgs,
        hasDbIndex,
        hasUnique,
        hasPrimaryKey
      });

      if (fieldType === "ForeignKey" || fieldType === "OneToOneField" || fieldType === "ManyToManyField") {
        const target = extractRelationTarget(rawArgs);
        relations.push({
          from: block.name,
          to: target,
          field: fieldName,
          type: fieldType
        });
      }
    }

    models.push({
      name: block.name,
      app,
      filePath,
      fields,
      relations,
      metaBlock: extractMetaBlock(block.body)
    });
  }

  return models;
}

function extractModelBlocks(content: string): Array<{ name: string; body: string }> {
  const lines = content.split(/\r?\n/);
  const blocks: Array<{ name: string; body: string }> = [];
  let i = 0;

  while (i < lines.length) {
    const cls = lines[i].match(/^class\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*:\s*$/);
    if (!cls) {
      i += 1;
      continue;
    }

    const name = cls[1];
    const bases = cls[2];
    if (!/\bmodels\.Model\b/.test(bases) && !/\bModel\b/.test(bases)) {
      i += 1;
      continue;
    }

    const start = i + 1;
    let end = lines.length;
    for (let j = start; j < lines.length; j += 1) {
      if (/^class\s+[A-Za-z_]\w*\s*\([^)]*\)\s*:/.test(lines[j])) {
        end = j;
        break;
      }
    }

    blocks.push({ name, body: lines.slice(start, end).join("\n") });
    i = end;
  }

  return blocks;
}

function extractMetaBlock(body: string): string {
  const lines = body.split(/\r?\n/);
  const metaStart = lines.findIndex((line) => /^\s*class\s+Meta\s*:/.test(line));
  if (metaStart === -1) {
    return "";
  }

  const startIndent = getIndent(lines[metaStart]);
  const metaLines: string[] = [];
  for (let i = metaStart + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim().length === 0) {
      metaLines.push(line);
      continue;
    }
    const indent = getIndent(line);
    if (indent <= startIndent) {
      break;
    }
    metaLines.push(line);
  }

  return metaLines.join("\n");
}

function getIndent(line: string): number {
  const match = line.match(/^(\s*)/);
  return match ? match[1].length : 0;
}

function extractRelationTarget(rawArgs: string): string {
  const firstArgMatch = rawArgs.match(/^\s*([A-Za-z_]\w*|["'][^"']+["'])/);
  if (!firstArgMatch) {
    return "UnknownModel";
  }
  return firstArgMatch[1].replace(/^["']|["']$/g, "");
}

function buildPerformanceAnalysis(models: ModelDef[]): { warnings: string[]; suggestions: string[] } {
  const warnings: string[] = [];
  const suggestions: string[] = [];

  for (const model of models) {
    const hasMetaIndexes = /\bindexes\s*=/.test(model.metaBlock) || /\bindex_together\s*=/.test(model.metaBlock);

    for (const relation of model.relations) {
      if (relation.type === "ForeignKey") {
        const field = model.fields.find((f) => f.name === relation.field);
        if (field && /\bdb_index\s*=\s*False\b/.test(field.rawArgs)) {
          warnings.push(
            `${model.name}.${relation.field} disables FK index in ${model.filePath}. This may slow joins and filters.`
          );
        }
      }
    }

    for (const field of model.fields) {
      const fieldType = field.type;
      const likelyFilterField = /(_id|slug|email|status|created_at|updated_at)$/i.test(field.name);
      const isSearchRelevant = fieldType === "CharField" || fieldType === "DateTimeField" || fieldType === "IntegerField";

      if (likelyFilterField && isSearchRelevant && !field.hasDbIndex && !field.hasUnique) {
        suggestions.push(
          `${model.name}.${field.name} looks query-heavy but is not indexed. Consider db_index=True or Meta.indexes.`
        );
      }
    }

    if (!hasMetaIndexes && model.fields.length >= 8) {
      suggestions.push(
        `${model.name} has many fields but no Meta.indexes/index_together. Consider composite indexes for frequent filters.`
      );
    }
  }

  if (models.some((m) => m.relations.some((r) => r.type === "ForeignKey" || r.type === "OneToOneField"))) {
    suggestions.push("Use select_related() for FK/OneToOne-heavy read paths to reduce query count.");
  }
  if (models.some((m) => m.relations.some((r) => r.type === "ManyToManyField"))) {
    suggestions.push("Use prefetch_related() on ManyToMany access to avoid N+1 queries.");
  }

  return { warnings, suggestions };
}

function buildMermaidER(models: ModelDef[]): string {
  const lines: string[] = ["erDiagram"];
  const relationSymbol: Record<RelationType, string> = {
    ForeignKey: "}o--||",
    OneToOneField: "||--||",
    ManyToManyField: "}o--o{"
  };

  for (const model of models) {
    lines.push(`  ${normalizeId(model.name)} {`);
    for (const field of buildERFieldRows(model)) {
      lines.push(`    ${field}`);
    }
    lines.push("  }");
  }

  for (const model of models) {
    for (const relation of model.relations) {
      lines.push(`  ${normalizeId(model.name)} ${relationSymbol[relation.type]} ${normalizeId(relation.to)} : ${relation.field}`);
    }
  }

  return lines.join("\n") + "\n";
}

function buildERFieldRows(model: ModelDef): string[] {
  const rows: string[] = [];
  const relationByField = new Map<string, RelationDef>();
  for (const relation of model.relations) {
    relationByField.set(relation.field, relation);
  }

  const hasExplicitPk = model.fields.some((f) => f.hasPrimaryKey);
  if (!hasExplicitPk) {
    rows.push("int id PK");
  }

  for (const field of model.fields) {
    const relation = relationByField.get(field.name);
    const isFkLike = relation?.type === "ForeignKey" || relation?.type === "OneToOneField";
    const mermaidType = toMermaidFieldType(field.type);
    const fieldName = isFkLike && !field.name.endsWith("_id") ? `${field.name}_id` : field.name;
    const tags: string[] = [];
    if (field.hasPrimaryKey) {
      tags.push("PK");
    }
    if (isFkLike) {
      tags.push("FK");
    }
    const suffix = tags.length > 0 ? ` ${tags.join(",")}` : "";
    rows.push(`${mermaidType} ${normalizeId(fieldName)}${suffix}`);
  }

  return rows;
}

function toMermaidFieldType(djangoType: string): string {
  const map: Record<string, string> = {
    AutoField: "int",
    BigAutoField: "bigint",
    IntegerField: "int",
    BigIntegerField: "bigint",
    SmallIntegerField: "smallint",
    PositiveIntegerField: "int",
    PositiveSmallIntegerField: "smallint",
    CharField: "string",
    TextField: "text",
    SlugField: "string",
    EmailField: "string",
    URLField: "string",
    UUIDField: "uuid",
    BooleanField: "boolean",
    DateField: "date",
    TimeField: "time",
    DateTimeField: "datetime",
    DecimalField: "decimal",
    FloatField: "float",
    JSONField: "json",
    ForeignKey: "int",
    OneToOneField: "int",
    ManyToManyField: "relation"
  };
  return map[djangoType] ?? "string";
}

function normalizeId(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_]/g, "_");
}

function showGraphWebview(context: vscode.ExtensionContext, result: AnalysisResult): void {
  const panel = vscode.window.createWebviewPanel(
    "djangoModelGraph",
    "Django Model Relationship Graph",
    vscode.ViewColumn.One,
    { enableScripts: true }
  );

  const graphData = JSON.stringify(buildGraphData(result.models), undefined, 2);
  const modelCards = buildModelCards(result.models);
  const warnings = result.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join("");
  const suggestions = result.suggestions.map((s) => `<li>${escapeHtml(s)}</li>`).join("");
  const mermaid = escapeHtml(buildMermaidER(result.models));

  panel.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Django Model Graph</title>
  <style>
    :root {
      --bg: #08111f;
      --card: #0f1d34;
      --card-edge: #213a63;
      --text: #e8eefb;
      --muted: #94a7c6;
      --warn: #ffbe55;
      --ok: #67e8c6;
      --fk: #77b8ff;
      --o2o: #ffd166;
      --m2m: #72efdd;
      --accent: #8ab8ff;
    }
    body {
      margin: 0;
      font-family: "Segoe UI", sans-serif;
      background:
        radial-gradient(circle at 10% 0%, #16315a 0%, transparent 30%),
        radial-gradient(circle at 90% 100%, #102845 0%, transparent 26%),
        var(--bg);
      color: var(--text);
    }
    .wrap {
      display: grid;
      grid-template-columns: minmax(620px, 2fr) minmax(340px, 1fr);
      gap: 12px;
      padding: 12px;
      min-height: 100vh;
      box-sizing: border-box;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--card-edge);
      border-radius: 12px;
      padding: 12px;
    }
    h2, h3 {
      margin: 0;
    }
    .graph-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 8px;
    }
    .toolbar {
      display: flex;
      gap: 8px;
    }
    .btn {
      border: 1px solid #3a5684;
      border-radius: 8px;
      background: #11284a;
      color: #d7e5ff;
      font-size: 12px;
      cursor: pointer;
      padding: 6px 10px;
    }
    .btn:hover {
      border-color: #6e95ce;
      background: #15335d;
    }
    #canvas {
      width: 100%;
      height: 74vh;
      border-radius: 8px;
      background:
        linear-gradient(transparent 23px, rgba(118, 169, 246, 0.08) 24px),
        linear-gradient(90deg, transparent 23px, rgba(118, 169, 246, 0.08) 24px),
        #0a1528;
      background-size: 24px 24px, 24px 24px, auto;
      border: 1px solid #27456f;
    }
    .hint { color: var(--muted); font-size: 12px; margin-top: 4px; }
    ul { padding-left: 18px; }
    .warn { color: var(--warn); }
    .ok { color: var(--ok); }
    .legend {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      margin: 8px 0 0;
      font-size: 12px;
      color: var(--muted);
    }
    .legend span {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      display: inline-block;
    }
    pre {
      background: #0a162b;
      border: 1px solid #1f355c;
      border-radius: 8px;
      padding: 8px;
      overflow: auto;
      white-space: pre;
      color: #c7d6ef;
    }
    .side-col {
      display: grid;
      gap: 12px;
      align-content: start;
      max-height: calc(100vh - 24px);
      overflow: auto;
      padding-right: 2px;
    }
    .model-grid {
      display: grid;
      grid-template-columns: 1fr;
      gap: 8px;
      max-height: 34vh;
      overflow: auto;
      padding-right: 2px;
    }
    .model-card {
      border: 1px solid #2a4977;
      border-radius: 8px;
      padding: 8px;
      background: #0c1a31;
    }
    .model-name {
      font-weight: 600;
      color: #dce8ff;
      margin-bottom: 6px;
    }
    .fields {
      font-family: Consolas, monospace;
      font-size: 12px;
      color: #aac2e7;
      line-height: 1.4;
      white-space: pre-wrap;
      margin: 0;
    }
    .pill {
      border: 1px solid #3d5f90;
      border-radius: 999px;
      font-size: 10px;
      padding: 1px 6px;
      margin-left: 6px;
      color: #b6ccf1;
    }
    @media (max-width: 1080px) {
      .wrap { grid-template-columns: 1fr; }
      #canvas { height: 58vh; }
      .model-grid { max-height: 30vh; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="graph-header">
        <div>
          <h2>Relationship Graph</h2>
          <div class="hint">Drag nodes, wheel to zoom, hold Space + drag to pan.</div>
        </div>
        <div class="toolbar">
          <button id="resetView" class="btn">Reset View</button>
          <button id="reflow" class="btn">Reflow</button>
        </div>
      </div>
      <div class="legend">
        <span><i class="dot" style="background: var(--fk)"></i> ForeignKey</span>
        <span><i class="dot" style="background: var(--o2o)"></i> OneToOne</span>
        <span><i class="dot" style="background: var(--m2m)"></i> ManyToMany</span>
      </div>
      <canvas id="canvas"></canvas>
    </div>
    <div class="side-col">
      <div class="card">
        <h3>Models & Fields</h3>
        <div class="hint">Field markers: <span class="pill">PK</span> <span class="pill">FK</span></div>
        <div class="model-grid">${modelCards}</div>
      </div>
      <div class="card">
        <h3>Performance Review</h3>
        <div class="warn"><strong>Warnings</strong></div>
        <ul>${warnings || "<li class='ok'>No immediate index warnings found.</li>"}</ul>
        <div class="ok"><strong>Suggestions</strong></div>
        <ul>${suggestions || "<li>No suggestions.</li>"}</ul>
      </div>
      <div class="card">
        <h3>ER Source (Mermaid)</h3>
        <pre>${mermaid}</pre>
      </div>
    </div>
  </div>
  <script>
    const data = ${graphData};
    const canvas = document.getElementById("canvas");
    const ctx = canvas.getContext("2d");
    const resetViewButton = document.getElementById("resetView");
    const reflowButton = document.getElementById("reflow");
    const relationColors = {
      ForeignKey: "#77b8ff",
      OneToOneField: "#ffd166",
      ManyToManyField: "#72efdd"
    };
    const relationDash = {
      ForeignKey: [],
      OneToOneField: [5, 5],
      ManyToManyField: [10, 6]
    };

    let scale = 1;
    let offsetX = 0;
    let offsetY = 0;
    let isPanning = false;
    let draggedNode = null;
    let lastPointer = { x: 0, y: 0 };
    let pointerDown = false;
    let spacePressed = false;

    function resize() {
      const rect = canvas.getBoundingClientRect();
      canvas.width = rect.width * window.devicePixelRatio;
      canvas.height = rect.height * window.devicePixelRatio;
      ctx.setTransform(window.devicePixelRatio, 0, 0, window.devicePixelRatio, 0, 0);
    }
    resize();
    window.addEventListener("resize", resize);

    const nodes = data.nodes.map((n, i) => ({
      ...n,
      x: 120 + (i % 5) * 170 + Math.random() * 30,
      y: 80 + Math.floor(i / 5) * 130 + Math.random() * 30,
      vx: 0,
      vy: 0,
      fx: 0,
      fy: 0
    }));
    const byId = Object.fromEntries(nodes.map(n => [n.id, n]));
    const links = data.links.map(l => ({ ...l, a: byId[l.source], b: byId[l.target] })).filter(l => l.a && l.b);

    function resetView() {
      scale = 1;
      offsetX = 0;
      offsetY = 0;
    }

    function reflow() {
      nodes.forEach((n, i) => {
        n.x = 120 + (i % 5) * 170 + Math.random() * 30;
        n.y = 80 + Math.floor(i / 5) * 130 + Math.random() * 30;
        n.vx = 0;
        n.vy = 0;
      });
      resetView();
    }

    resetViewButton.addEventListener("click", resetView);
    reflowButton.addEventListener("click", reflow);

    window.addEventListener("keydown", (e) => {
      if (e.code === "Space") {
        spacePressed = true;
        canvas.style.cursor = "grab";
      }
    });
    window.addEventListener("keyup", (e) => {
      if (e.code === "Space") {
        spacePressed = false;
        if (!pointerDown) {
          canvas.style.cursor = "default";
        }
      }
    });

    function screenToWorld(x, y) {
      const rect = canvas.getBoundingClientRect();
      return {
        x: (x - rect.left - offsetX) / scale,
        y: (y - rect.top - offsetY) / scale
      };
    }

    function pickNode(clientX, clientY) {
      const p = screenToWorld(clientX, clientY);
      for (let i = nodes.length - 1; i >= 0; i--) {
        const n = nodes[i];
        if (Math.abs(p.x - n.x) <= 62 && Math.abs(p.y - n.y) <= 22) {
          return n;
        }
      }
      return null;
    }

    canvas.addEventListener("mousedown", (e) => {
      pointerDown = true;
      lastPointer = { x: e.clientX, y: e.clientY };
      if (spacePressed) {
        isPanning = true;
        canvas.style.cursor = "grabbing";
        return;
      }
      const picked = pickNode(e.clientX, e.clientY);
      if (picked) {
        draggedNode = picked;
        draggedNode.vx = 0;
        draggedNode.vy = 0;
        canvas.style.cursor = "move";
      }
    });

    window.addEventListener("mouseup", () => {
      pointerDown = false;
      isPanning = false;
      draggedNode = null;
      canvas.style.cursor = spacePressed ? "grab" : "default";
    });

    window.addEventListener("mousemove", (e) => {
      if (!pointerDown) {
        return;
      }
      const dx = e.clientX - lastPointer.x;
      const dy = e.clientY - lastPointer.y;
      lastPointer = { x: e.clientX, y: e.clientY };

      if (isPanning) {
        offsetX += dx;
        offsetY += dy;
        return;
      }
      if (draggedNode) {
        const p = screenToWorld(e.clientX, e.clientY);
        draggedNode.x = p.x;
        draggedNode.y = p.y;
      }
    });

    canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const worldX = (mx - offsetX) / scale;
      const worldY = (my - offsetY) / scale;
      const zoom = e.deltaY < 0 ? 1.1 : 0.9;
      const nextScale = Math.max(0.45, Math.min(2.8, scale * zoom));
      scale = nextScale;
      offsetX = mx - worldX * scale;
      offsetY = my - worldY * scale;
    }, { passive: false });

    function step() {
      for (const n of nodes) {
        n.vx *= 0.92;
        n.vy *= 0.92;
      }
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const a = nodes[i], b = nodes[j];
          let dx = b.x - a.x, dy = b.y - a.y;
          const dist2 = Math.max(40, dx * dx + dy * dy);
          const repulse = 1400 / dist2;
          const d = Math.sqrt(dist2);
          dx /= d; dy /= d;
          a.vx -= dx * repulse; a.vy -= dy * repulse;
          b.vx += dx * repulse; b.vy += dy * repulse;
        }
      }
      for (const l of links) {
        const dx = l.b.x - l.a.x, dy = l.b.y - l.a.y;
        const d = Math.max(1, Math.sqrt(dx * dx + dy * dy));
        const force = (d - 150) * 0.003;
        const ux = dx / d, uy = dy / d;
        l.a.vx += ux * force; l.a.vy += uy * force;
        l.b.vx -= ux * force; l.b.vy -= uy * force;
      }
      for (const n of nodes) {
        if (draggedNode === n) {
          continue;
        }
        n.x += n.vx; n.y += n.vy;
        n.x = Math.max(50, Math.min(1600, n.x));
        n.y = Math.max(40, Math.min(1200, n.y));
      }
    }

    function drawArrow(x1, y1, x2, y2) {
      const ang = Math.atan2(y2 - y1, x2 - x1);
      const len = 8;
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - Math.cos(ang - 0.35) * len, y2 - Math.sin(ang - 0.35) * len);
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - Math.cos(ang + 0.35) * len, y2 - Math.sin(ang + 0.35) * len);
      ctx.stroke();
    }

    function draw() {
      ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
      ctx.save();
      ctx.translate(offsetX, offsetY);
      ctx.scale(scale, scale);

      for (const l of links) {
        ctx.lineWidth = 1.4;
        ctx.strokeStyle = relationColors[l.type] || "#77b8ff";
        ctx.setLineDash(relationDash[l.type] || []);
        ctx.beginPath();
        ctx.moveTo(l.a.x, l.a.y);
        ctx.lineTo(l.b.x, l.b.y);
        ctx.stroke();
        ctx.setLineDash([]);
        drawArrow(l.a.x, l.a.y, l.b.x, l.b.y);

        const mx = (l.a.x + l.b.x) / 2;
        const my = (l.a.y + l.b.y) / 2;
        ctx.font = "11px Segoe UI";
        ctx.fillStyle = "#d7e7ff";
        ctx.fillText(l.field, mx + 4, my - 4);
      }
      for (const n of nodes) {
        const w = 130, h = 38;
        const grad = ctx.createLinearGradient(n.x - w / 2, n.y - h / 2, n.x + w / 2, n.y + h / 2);
        grad.addColorStop(0, "#16315a");
        grad.addColorStop(1, "#112648");
        ctx.fillStyle = grad;
        ctx.strokeStyle = "#8ab8ff";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(n.x - w / 2, n.y - h / 2, w, h, 7);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "#e9f1ff";
        ctx.font = "600 12px Segoe UI";
        ctx.textAlign = "center";
        ctx.fillText(n.label, n.x, n.y + 5);
      }
      ctx.restore();
    }

    function tick() {
      step();
      draw();
      requestAnimationFrame(tick);
    }
    tick();
  </script>
</body>
</html>`;

  context.subscriptions.push(panel);
}

function buildGraphData(models: ModelDef[]): {
  nodes: Array<{ id: string; label: string }>;
  links: Array<{ source: string; target: string; type: string; field: string }>;
} {
  const nodeSet = new Map<string, { id: string; label: string }>();
  const links: Array<{ source: string; target: string; type: string; field: string }> = [];

  for (const model of models) {
    nodeSet.set(model.name, { id: model.name, label: model.name });
    for (const relation of model.relations) {
      nodeSet.set(relation.to, { id: relation.to, label: relation.to });
      links.push({
        source: relation.from,
        target: relation.to,
        type: relation.type,
        field: relation.field
      });
    }
  }

  return {
    nodes: Array.from(nodeSet.values()),
    links
  };
}

function buildModelCards(models: ModelDef[]): string {
  return models
    .map((model) => {
      const rows = buildERFieldRows(model)
        .map((row) => escapeHtml(row))
        .join("\n");
      return `<div class="model-card">
  <div class="model-name">${escapeHtml(model.name)}</div>
  <pre class="fields">${rows || "No fields parsed."}</pre>
</div>`;
    })
    .join("");
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
