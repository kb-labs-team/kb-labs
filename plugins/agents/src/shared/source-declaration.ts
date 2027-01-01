// Navigation hints only. Never use a suggested declaration as edit authorization.
export const sourceDeclaration = /^(?:export\s+)?(?:func(?:\s*\([^)]*\))?|function|type|class|interface|def)\s+([A-Za-z_]\w{0,95})\b/;
