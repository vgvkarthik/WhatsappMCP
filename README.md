# WhatsApp MCP

This project is a simple Node.js application for interacting with WhatsApp through an MCP-style workflow.

## What this project does

- Runs a small Node.js entry point from [index.js](index.js)
- Uses the package configuration in [package.json](package.json)
- Includes a WhatsApp session directory for local runtime data

## Project structure

- [index.js](index.js) - Main application entry point
- [package.json](package.json) - Project dependencies and scripts
- [downloads/](downloads/) - Downloaded files and runtime artifacts
- [wa-session/](wa-session/) - Local WhatsApp session data

## Getting started

1. Install dependencies:
   ```bash
   npm install
   ```

2. Start the application:
   ```bash
   node index.js
   ```

## Notes

This is a lightweight starter project and may need additional configuration depending on your environment and WhatsApp integration requirements.
