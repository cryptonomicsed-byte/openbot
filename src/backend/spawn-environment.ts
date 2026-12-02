const SYSTEM_NAMES = new Set([
  "PATH",
  "Path",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "COLORTERM",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "SSH_AUTH_SOCK",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "SYSTEMROOT",
  "SystemRoot",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
]);

const SYSTEM_PREFIXES = ["LC_", "XDG_"];

const PROVIDER_PREFIXES = [
  "ANTHROPIC_",
  "CLAUDE_",
  "OPENAI_",
  "CODEX_",
  "AZURE_OPENAI_",
  "GEMINI_",
  "GOOGLE_",
  "VERTEX_",
  "XAI_",
  "GROK_",
  "MISTRAL_",
  "DEEPSEEK_",
  "GROQ_",
  "OPENROUTER_",
  "OPENCODE_",
  "MOONSHOT_",
  "KIMI_",
  "QWEN_",
  "DASHSCOPE_",
  "ZAI_",
  "ZHIPU_",
  "CURSOR_",
  "AMP_",
  "FACTORY_",
  "HERMES_",
  "OLLAMA_",
  "LMSTUDIO_",
  "AWS_",
  "CLOUDSDK_",
  "NODE_",
  "NPM_CONFIG_",
  "BUN_",
  "PYTHON",
  "UV_",
  "PIP_",
  "JAVA_",
  "GIT_",
];

const HOST_SECRETS = [/^DOTENV_PRIVATE_KEY/u, /^OPENBOT_.*(KEY|TOKEN|SECRET|PASSWORD)/u, /^NEAR_/u, /^CLOUDFLARE_/u];

function allowed(name: string): boolean {
  if (HOST_SECRETS.some((pattern) => pattern.test(name))) return false;
  if (SYSTEM_NAMES.has(name) || SYSTEM_NAMES.has(name.toUpperCase())) return true;
  const upper = name.toUpperCase();
  return (
    SYSTEM_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
    PROVIDER_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
}

export function allowedSpawnEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) if (value !== undefined && allowed(name)) out[name] = value;
  return out;
}

export function minimalCommandEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { TERM: "dumb", NO_COLOR: "1", GIT_TERMINAL_PROMPT: "0" };
  for (const name of [
    "PATH",
    "Path",
    "HOME",
    "USER",
    "LANG",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SYSTEMROOT",
    "SystemRoot",
    "PATHEXT",
    "COMSPEC",
  ]) {
    const value = base[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}
