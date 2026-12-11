{
  "name": "@suveren/gateway",
  "version": "__VERSION__",
  "description": "Suveren gateway \u2014 local agent gateway built in compliance with the Human Agency Protocol (HAP). Runs the UI, control plane, and MCP server in one Node process.",
  "type": "module",
  "main": "server.js",
  "bin": {
    "suveren-gateway": "bin/suveren-gateway.js"
  },
  "scripts": {
    "start": "node server.js",
    "postinstall": "node scripts/postinstall.js"
  },
  "files": [
    "bin",
    "lib",
    "dist",
    "helper",
    "scripts",
    "content",
    "profiles",
    "server.js",
    "README.md",
    "LICENSE",
    "NOTICE"
  ],
  "engines": {
    "node": ">=22"
  },
  "dependencies": {},
  "repository": {
    "type": "git",
    "url": "git+https://github.com/suverenai/suveren-gateway.git"
  },
  "homepage": "https://www.suveren.ai",
  "license": "Apache-2.0",
  "keywords": [
    "suveren",
    "hap",
    "human-agency-protocol",
    "ai-agent",
    "mcp",
    "gateway",
    "authorization"
  ]
}
