/**
 * Universal File Format Classifier
 * Maps ANY file on Earth (including extensionless files like Dockerfile, Makefile, .env)
 * into a structured folder path under `uploads/`.
 */
(function (root) {
  const EXACT_NAME_MAP = {
    dockerfile: { folder: "docker", label: "Docker", icon: "🐳" },
    ".dockerignore": { folder: "docker", label: "Docker", icon: "🐳" },
    makefile: { folder: "code/build", label: "Build / Config", icon: "⚙️" },
    gnumakefile: { folder: "code/build", label: "Build / Config", icon: "⚙️" },
    jenkinsfile: { folder: "code/build", label: "CI / Build", icon: "⚙️" },
    vagrantfile: { folder: "code/build", label: "Build / Config", icon: "⚙️" },
    procfile: { folder: "code/build", label: "Build / Config", icon: "⚙️" },
    gemfile: { folder: "code/ruby", label: "Ruby", icon: "💎" },
    rakefile: { folder: "code/ruby", label: "Ruby", icon: "💎" },
    cmakelists: { folder: "code/build", label: "Build / Config", icon: "⚙️" },
    "cmakelists.txt": { folder: "code/build", label: "Build / Config", icon: "⚙️" },
    ".gitignore": { folder: "config", label: "Config", icon: "🔧" },
    ".gitattributes": { folder: "config", label: "Config", icon: "🔧" },
    ".editorconfig": { folder: "config", label: "Config", icon: "🔧" },
    ".env": { folder: "config", label: "Config", icon: "🔧" },
    license: { folder: "text", label: "Text / Docs", icon: "📄" },
    readme: { folder: "text", label: "Text / Docs", icon: "📄" }
  };

  const EXT_MAP = {
    // Docker
    dockerfile: { folder: "docker", label: "Docker", icon: "🐳" },

    // YAML
    yaml: { folder: "yaml", label: "YAML", icon: "📋" },
    yml: { folder: "yaml", label: "YAML", icon: "📋" },

    // JSON
    json: { folder: "json", label: "JSON", icon: "{ }" },
    jsonl: { folder: "json", label: "JSON", icon: "{ }" },
    ndjson: { folder: "json", label: "JSON", icon: "{ }" },
    jsonc: { folder: "json", label: "JSON", icon: "{ }" },

    // Text & Markdown
    txt: { folder: "text", label: "Text", icon: "📄" },
    md: { folder: "text", label: "Markdown", icon: "📝" },
    markdown: { folder: "text", label: "Markdown", icon: "📝" },
    rst: { folder: "text", label: "Text", icon: "📄" },
    log: { folder: "text", label: "Logs", icon: "📄" },
    csv: { folder: "data", label: "Data", icon: "📊" },
    tsv: { folder: "data", label: "Data", icon: "📊" },

    // Archives
    zip: { folder: "archives", label: "Archive", icon: "🗜️" },
    tar: { folder: "archives", label: "Archive", icon: "🗜️" },
    gz: { folder: "archives", label: "Archive", icon: "🗜️" },
    tgz: { folder: "archives", label: "Archive", icon: "🗜️" },
    bz2: { folder: "archives", label: "Archive", icon: "🗜️" },
    xz: { folder: "archives", label: "Archive", icon: "🗜️" },
    "7z": { folder: "archives", label: "Archive", icon: "🗜️" },
    rar: { folder: "archives", label: "Archive", icon: "🗜️" },
    jar: { folder: "archives", label: "Archive", icon: "🗜️" },
    war: { folder: "archives", label: "Archive", icon: "🗜️" },
    whl: { folder: "archives", label: "Archive", icon: "🗜️" },

    // Images
    png: { folder: "images", label: "Image", icon: "🖼️" },
    jpg: { folder: "images", label: "Image", icon: "🖼️" },
    jpeg: { folder: "images", label: "Image", icon: "🖼️" },
    gif: { folder: "images", label: "Image", icon: "🖼️" },
    webp: { folder: "images", label: "Image", icon: "🖼️" },
    svg: { folder: "images", label: "Image", icon: "🖼️" },
    bmp: { folder: "images", label: "Image", icon: "🖼️" },
    ico: { folder: "images", label: "Image", icon: "🖼️" },
    avif: { folder: "images", label: "Image", icon: "🖼️" },
    heic: { folder: "images", label: "Image", icon: "🖼️" },
    tiff: { folder: "images", label: "Image", icon: "🖼️" },
    tif: { folder: "images", label: "Image", icon: "🖼️" },

    // Code - Python
    py: { folder: "code/python", label: "Python", icon: "🐍" },
    ipynb: { folder: "code/python", label: "Jupyter Notebook", icon: "📓" },
    pyi: { folder: "code/python", label: "Python", icon: "🐍" },
    pyx: { folder: "code/python", label: "Python", icon: "🐍" },

    // Code - JavaScript / TypeScript
    js: { folder: "code/javascript", label: "JavaScript", icon: "⚡" },
    jsx: { folder: "code/javascript", label: "JSX", icon: "⚡" },
    ts: { folder: "code/javascript", label: "TypeScript", icon: "⚡" },
    tsx: { folder: "code/javascript", label: "TSX", icon: "⚡" },
    mjs: { folder: "code/javascript", label: "JavaScript", icon: "⚡" },
    cjs: { folder: "code/javascript", label: "JavaScript", icon: "⚡" },
    vue: { folder: "code/javascript", label: "Vue", icon: "⚡" },
    svelte: { folder: "code/javascript", label: "Svelte", icon: "⚡" },

    // Code - Web
    html: { folder: "code/web", label: "HTML", icon: "🌐" },
    htm: { folder: "code/web", label: "HTML", icon: "🌐" },
    css: { folder: "code/web", label: "CSS", icon: "🎨" },
    scss: { folder: "code/web", label: "SCSS", icon: "🎨" },
    sass: { folder: "code/web", label: "SASS", icon: "🎨" },
    less: { folder: "code/web", label: "LESS", icon: "🎨" },

    // Code - SQL
    sql: { folder: "code/sql", label: "SQL", icon: "🗄️" },
    psql: { folder: "code/sql", label: "SQL", icon: "🗄️" },
    plsql: { folder: "code/sql", label: "SQL", icon: "🗄️" },

    // Code - Shell
    sh: { folder: "code/shell", label: "Shell", icon: "💻" },
    bash: { folder: "code/shell", label: "Bash", icon: "💻" },
    zsh: { folder: "code/shell", label: "Zsh", icon: "💻" },
    fish: { folder: "code/shell", label: "Fish", icon: "💻" },
    ps1: { folder: "code/shell", label: "PowerShell", icon: "💻" },
    bat: { folder: "code/shell", label: "Batch", icon: "💻" },
    cmd: { folder: "code/shell", label: "Batch", icon: "💻" },

    // Code - Systems (C/C++/Go/Rust)
    c: { folder: "code/systems", label: "C", icon: "⚙️" },
    h: { folder: "code/systems", label: "C/C++ Header", icon: "⚙️" },
    cpp: { folder: "code/systems", label: "C++", icon: "⚙️" },
    cc: { folder: "code/systems", label: "C++", icon: "⚙️" },
    hpp: { folder: "code/systems", label: "C++ Header", icon: "⚙️" },
    go: { folder: "code/systems", label: "Go", icon: "⚙️" },
    rs: { folder: "code/systems", label: "Rust", icon: "🦀" },
    zig: { folder: "code/systems", label: "Zig", icon: "⚙️" },
    asm: { folder: "code/systems", label: "Assembly", icon: "⚙️" },

    // Code - JVM
    java: { folder: "code/jvm", label: "Java", icon: "☕" },
    kt: { folder: "code/jvm", label: "Kotlin", icon: "☕" },
    kts: { folder: "code/jvm", label: "Kotlin", icon: "☕" },
    scala: { folder: "code/jvm", label: "Scala", icon: "☕" },
    groovy: { folder: "code/jvm", label: "Groovy", icon: "☕" },
    clj: { folder: "code/jvm", label: "Clojure", icon: "☕" },

    // Code - Other Languages & IaC
    rb: { folder: "code/other-code", label: "Ruby", icon: "💎" },
    php: { folder: "code/other-code", label: "PHP", icon: "🐘" },
    cs: { folder: "code/other-code", label: "C#", icon: "💻" },
    swift: { folder: "code/other-code", label: "Swift", icon: "🦅" },
    dart: { folder: "code/other-code", label: "Dart", icon: "🎯" },
    r: { folder: "code/other-code", label: "R", icon: "📈" },
    lua: { folder: "code/other-code", label: "Lua", icon: "🌙" },
    pl: { folder: "code/other-code", label: "Perl", icon: "💻" },
    ex: { folder: "code/other-code", label: "Elixir", icon: "💧" },
    exs: { folder: "code/other-code", label: "Elixir", icon: "💧" },
    hs: { folder: "code/other-code", label: "Haskell", icon: "λ" },
    tf: { folder: "code/iac", label: "Terraform", icon: "🏗️" },
    tfvars: { folder: "code/iac", label: "Terraform", icon: "🏗️" },
    hcl: { folder: "code/iac", label: "HCL", icon: "🏗️" },
    proto: { folder: "code/other-code", label: "Protobuf", icon: "📡" },
    graphql: { folder: "code/other-code", label: "GraphQL", icon: "◈" },
    gql: { folder: "code/other-code", label: "GraphQL", icon: "◈" },

    // Config
    toml: { folder: "config", label: "TOML", icon: "🔧" },
    ini: { folder: "config", label: "INI", icon: "🔧" },
    cfg: { folder: "config", label: "Config", icon: "🔧" },
    conf: { folder: "config", label: "Config", icon: "🔧" },
    env: { folder: "config", label: "Env", icon: "🔧" },
    xml: { folder: "config", label: "XML", icon: "🔧" },
    properties: { folder: "config", label: "Properties", icon: "🔧" },

    // Data / Big Data
    parquet: { folder: "data", label: "Parquet", icon: "📊" },
    avro: { folder: "data", label: "Avro", icon: "📊" },
    orc: { folder: "data", label: "ORC", icon: "📊" },
    sqlite: { folder: "data", label: "SQLite", icon: "🗄️" },
    db: { folder: "data", label: "Database", icon: "🗄️" },
    h5: { folder: "data", label: "HDF5", icon: "📊" },
    pkl: { folder: "data", label: "Pickle", icon: "📊" },
    feather: { folder: "data", label: "Feather", icon: "📊" },

    // Documents
    pdf: { folder: "documents", label: "PDF", icon: "📕" },
    doc: { folder: "documents", label: "Word", icon: "📘" },
    docx: { folder: "documents", label: "Word", icon: "📘" },
    xls: { folder: "documents", label: "Excel", icon: "📗" },
    xlsx: { folder: "documents", label: "Excel", icon: "📗" },
    ppt: { folder: "documents", label: "PowerPoint", icon: "📙" },
    pptx: { folder: "documents", label: "PowerPoint", icon: "📙" },
    rtf: { folder: "documents", label: "RTF", icon: "📄" },

    // Media
    mp4: { folder: "media", label: "Video", icon: "🎬" },
    mov: { folder: "media", label: "Video", icon: "🎬" },
    webm: { folder: "media", label: "Video", icon: "🎬" },
    mkv: { folder: "media", label: "Video", icon: "🎬" },
    mp3: { folder: "media", label: "Audio", icon: "🎵" },
    wav: { folder: "media", label: "Audio", icon: "🎵" },
    flac: { folder: "media", label: "Audio", icon: "🎵" },
    ogg: { folder: "media", label: "Audio", icon: "🎵" },
    m4a: { folder: "media", label: "Audio", icon: "🎵" }
  };

  function classifyFile(filename, options = {}) {
    const cleanName = (filename || "unnamed").split(/[\\/]/).pop().trim();
    const lower = cleanName.toLowerCase();

    if (options.isScreenshot) {
      return { folder: "images/screenshots", label: "Codebase Screenshot", icon: "📸" };
    }

    if (lower.startsWith("dockerfile") || lower.includes("docker-compose")) {
      return { folder: "docker", label: "Docker", icon: "🐳" };
    }

    if (lower.startsWith(".env")) {
      return { folder: "config", label: "Env Config", icon: "🔧" };
    }

    if (EXACT_NAME_MAP[lower]) {
      return EXACT_NAME_MAP[lower];
    }

    const parts = lower.split(".");
    if (parts.length > 1) {
      const ext = parts[parts.length - 1];
      if (EXT_MAP[ext]) {
        return EXT_MAP[ext];
      }
      // Dynamic fallback: group unknown extensions cleanly under other/<ext>
      const safeExt = ext.replace(/[^a-z0-9_-]/g, "");
      if (safeExt && safeExt.length <= 12) {
        return { folder: `other/${safeExt}`, label: `.${safeExt.toUpperCase()}`, icon: "📦" };
      }
    }

    return { folder: "other/misc", label: "File", icon: "📦" };
  }

  function sanitizeFilename(filename) {
    const base = (filename || "file").split(/[\\/]/).pop().trim();
    return base.replace(/[^a-zA-Z0-9._-]/g, "_") || "file";
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
    if (bytes < 1024) return `${bytes} B`;
    const units = ["KB", "MB", "GB"];
    let val = bytes / 1024;
    let idx = 0;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx++;
    }
    return `${val.toFixed(val >= 10 ? 1 : 2)} ${units[idx]}`;
  }

  const api = { classifyFile, sanitizeFilename, formatBytes };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.GitDropClassifier = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
