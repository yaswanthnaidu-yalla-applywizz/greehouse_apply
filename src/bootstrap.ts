if (process.env.AUTOBOTS_MCP_ONLY === 'true') {
  await import('./mcp/start.js');
} else {
  await import('./server/index.js');
}

export {};
