"use client";

import { useEffect, useRef, useState, useMemo } from "react";
import Link from "next/link";
import CyberBackground from "../components/CyberBackground";

interface DocTool {
  name: string;
  category: "tabs" | "inspection" | "automation" | "devqa" | "scraping" | "observability" | "reconstruction";
  description: string;
  schema: string;
  sampleCall: string;
  response: string;
}

const ALL_DOC_TOOLS: DocTool[] = [
  // 1. Tabs & Window
  {
    name: "list_tabs",
    category: "tabs",
    description: "Returns all currently open Chrome tabs, including their unique tab IDs, window IDs, page titles, active status, and URLs.",
    schema: "{}",
    sampleCall: '{\n  "name": "list_tabs",\n  "arguments": {}\n}',
    response: '[\n  {\n    "id": 414720296,\n    "title": "Creator Studio | Creatosaurus",\n    "url": "https://www.app.creatosaurus.io/",\n    "active": true\n  }\n]'
  },
  {
    name: "open_tab",
    category: "tabs",
    description: "Spawns a new browser tab in Google Chrome and navigates immediately to the specified URL.",
    schema: '{\n  "url": "string (required)"\n}',
    sampleCall: '{\n  "name": "open_tab",\n  "arguments": {\n    "url": "https://google.com"\n  }\n}',
    response: '{\n  "success": true,\n  "tabId": 414720300,\n  "url": "https://google.com"\n}'
  },
  {
    name: "close_tab",
    category: "tabs",
    description: "Closes tabs the agent is done with. Never closes a tab leased to another agent, or (with Do not disturb) the tab the user is looking at, unless force is true.",
    schema: '{\n  "tabId": "number (optional)",\n  "tabIds": "number[] (optional)",\n  "force": "boolean (optional)"\n}',
    sampleCall: '{\n  "name": "close_tab",\n  "arguments": {\n    "tabIds": [414720300, 414720301]\n  }\n}',
    response: '{\n  "closed": [414720300, 414720301]\n}'
  },
  {
    name: "navigate",
    category: "tabs",
    description: "Navigates an existing or currently active tab to a new URL, waiting for DOM readiness.",
    schema: '{\n  "url": "string (required)",\n  "tabId": "number (optional)"\n}',
    sampleCall: '{\n  "name": "navigate",\n  "arguments": {\n    "url": "https://github.com",\n    "tabId": 414720296\n  }\n}',
    response: '{\n  "success": true,\n  "status": "complete"\n}'
  },
  {
    name: "get_tab_info",
    category: "tabs",
    description: "Extracts metadata for a tab including viewport dimensions, favicon URL, audio state, and load status.",
    schema: '{\n  "tabId": "number (optional)"\n}',
    sampleCall: '{\n  "name": "get_tab_info",\n  "arguments": {}\n}',
    response: '{\n  "id": 414720296,\n  "width": 1186,\n  "height": 609,\n  "status": "complete",\n  "title": "Creator Studio"\n}'
  },
  {
    name: "set_viewport_size",
    category: "tabs",
    description: "Resizes the Chrome window to test responsive design breakpoints (mobile 375px, tablet 768px, desktop 1440px).",
    schema: '{\n  "width": "number (required)",\n  "height": "number (required)"\n}',
    sampleCall: '{\n  "name": "set_viewport_size",\n  "arguments": {\n    "width": 375,\n    "height": 812\n  }\n}',
    response: '{\n  "success": true,\n  "width": 375,\n  "height": 812\n}'
  },

  // 2. DOM & Inspection
  {
    name: "get_dom_snapshot",
    category: "inspection",
    description: "Captures full raw outerHTML DOM tree for complete layout inspection and structural analysis.",
    schema: '{\n  "tabId": "number (optional)"\n}',
    sampleCall: '{\n  "name": "get_dom_snapshot",\n  "arguments": {}\n}',
    response: '"<!DOCTYPE html><html><head>...</head><body>...</body></html>"'
  },
  {
    name: "get_clean_dom_snapshot",
    category: "inspection",
    description: "Extracts an LLM-optimized HTML structure by stripping bulky SVG paths, styles, scripts, and classes to save up to 94% tokens.",
    schema: '{\n  "rootSelector": "string (optional)",\n  "tabId": "number (optional)"\n}',
    sampleCall: '{\n  "name": "get_clean_dom_snapshot",\n  "arguments": {\n    "rootSelector": "main"\n  }\n}',
    response: '"<main><h1>Creator Studio</h1><button class=\\"submit-btn\\">Publish</button></main>"'
  },
  {
    name: "highlight_element",
    category: "inspection",
    description: "Visually highlights an element on the user's screen with an animated pulsing neon border and scrolls it into view.",
    schema: '{\n  "selector": "string (required)",\n  "tabId": "number (optional)"\n}',
    sampleCall: '{\n  "name": "highlight_element",\n  "arguments": {\n    "selector": "button.group-hover:opacity-100"\n  }\n}',
    response: '{\n  "success": true,\n  "highlighted": true\n}'
  },
  {
    name: "wait_for_user_click",
    category: "inspection",
    description: "Enters visual 'Pencil Mode'. Pauses execution until the user clicks any element in the browser. Returns computed CSS, styles, classes, and HTML.",
    schema: "{}",
    sampleCall: '{\n  "name": "wait_for_user_click",\n  "arguments": {}\n}',
    response: '{\n  "tagName": "BUTTON",\n  "classes": "submit-btn",\n  "computedStyles": { "color": "rgb(255,255,255)" }\n}'
  },
  {
    name: "capture_screenshot",
    category: "inspection",
    description: "Captures a visible screenshot of the active browser tab and returns the absolute local path to the saved PNG image.",
    schema: '{\n  "tabId": "number (optional)"\n}',
    sampleCall: '{\n  "name": "capture_screenshot",\n  "arguments": {}\n}',
    response: '{\n  "path": "C:\\\\Users\\\\...\\\\.devpilot-screenshot.png",\n  "mimeType": "image/png"\n}'
  },

  // 3. Automation & Forms
  {
    name: "click_element",
    category: "automation",
    description: "Simulates a user click on an element with automatic polling wait and Tailwind-escaped selector resilience.",
    schema: '{\n  "selector": "string (required)",\n  "timeoutMs": "number (optional, default: 3000)",\n  "tabId": "number (optional)"\n}',
    sampleCall: '{\n  "name": "click_element",\n  "arguments": {\n    "selector": "span.ml-[10px]"\n  }\n}',
    response: '{\n  "success": true,\n  "clicked": true\n}'
  },
  {
    name: "type_text",
    category: "automation",
    description: "Types text into an input or textarea using React-compatible state setters and input event triggers.",
    schema: '{\n  "selector": "string (required)",\n  "text": "string (required)",\n  "timeoutMs": "number (optional)",\n  "tabId": "number (optional)"\n}',
    sampleCall: '{\n  "name": "type_text",\n  "arguments": {\n    "selector": "input[type=\'search\']",\n    "text": "XtraDevPilot"\n  }\n}',
    response: '{\n  "success": true,\n  "value": "XtraDevPilot"\n}'
  },
  {
    name: "batch_fill_form",
    category: "automation",
    description: "Fills multiple form fields in a single rapid roundtrip (<200ms). Supports text, selects, checkboxes, and radio buttons.",
    schema: '{\n  "actions": "array of { selector, value, action, waitMs }",\n  "tabId": "number (optional)"\n}',
    sampleCall: '{\n  "name": "batch_fill_form",\n  "arguments": {\n    "actions": [\n      { "selector": "#firstName", "value": "Om", "action": "type" },\n      { "selector": "#lastName", "value": "Salunke", "action": "type" }\n    ]\n  }\n}',
    response: '{\n  "success": true,\n  "succeeded": 2,\n  "failed": 0\n}'
  },
  {
    name: "smart_select_combobox",
    category: "automation",
    description: "Selects options from modern searchable comboboxes (Workday, ARIA comboboxes, headless UI, and custom dropdowns).",
    schema: '{\n  "triggerSelector": "string (required)",\n  "optionText": "string (required)",\n  "searchQuery": "string (optional)",\n  "tabId": "number (optional)"\n}',
    sampleCall: '{\n  "name": "smart_select_combobox",\n  "arguments": {\n    "triggerSelector": "#country-btn",\n    "optionText": "India"\n  }\n}',
    response: '{\n  "success": true,\n  "selected": "India"\n}'
  },
  {
    name: "upload_file",
    category: "automation",
    description: "Uploads a local file directly into a file input or drag-and-drop zone without OS file chooser dialogues.",
    schema: '{\n  "filePath": "string (required)",\n  "selector": "string (optional, default: input[type=\'file\'])",\n  "tabId": "number (optional)"\n}',
    sampleCall: '{\n  "name": "upload_file",\n  "arguments": {\n    "filePath": "Om_Salunke_Resume_AI_SDE.pdf"\n  }\n}',
    response: '{\n  "success": true,\n  "file": "Om_Salunke_Resume_AI_SDE.pdf",\n  "size": 5247\n}'
  },
  {
    name: "scroll_page",
    category: "automation",
    description: "Scrolls the page or inner scrollable container by direction, pixel distance, or directly into view of an element.",
    schema: '{\n  "direction": "\'down\'|\'up\'|\'top\'|\'bottom\'",\n  "amount": "number",\n  "scrollToSelector": "string",\n  "smooth": "boolean"\n}',
    sampleCall: '{\n  "name": "scroll_page",\n  "arguments": {\n    "direction": "down",\n    "amount": 500,\n    "smooth": true\n  }\n}',
    response: '{\n  "success": true,\n  "scrollX": 0,\n  "scrollY": 500\n}'
  },
  {
    name: "wait_for_element",
    category: "automation",
    description: "Waits using MutationObserver for an element matching selector to appear, become visible, or detach.",
    schema: '{\n  "selector": "string (required)",\n  "timeoutMs": "number (default: 5000)",\n  "state": "\'visible\'|\'attached\'|\'detached\'"\n}',
    sampleCall: '{\n  "name": "wait_for_element",\n  "arguments": {\n    "selector": "#dashboard",\n    "state": "visible"\n  }\n}',
    response: '{\n  "success": true,\n  "found": true\n}'
  },

  // 4. Dev & QA Engine
  {
    name: "execute_script",
    category: "devqa",
    description: "Evaluates arbitrary JS expressions in the webpage context with automatic async IIFE wrapping and Redux/store access.",
    schema: '{\n  "script": "string (required)",\n  "tabId": "number (optional)"\n}',
    sampleCall: '{\n  "name": "execute_script",\n  "arguments": {\n    "script": "return document.title"\n  }\n}',
    response: '{\n  "result": "Creator Studio | Creatosaurus"\n}'
  },
  {
    name: "assert_element_state",
    category: "devqa",
    description: "QA assertion tool checking element visibility, enabled state, text content, or attributes with pass/fail reports.",
    schema: '{\n  "selector": "string (required)",\n  "condition": "\'is_visible\'|\'is_hidden\'|\'is_enabled\'|\'contains_text\'|\'has_value\'|\'has_attribute\'",\n  "expected": "string (optional)"\n}',
    sampleCall: '{\n  "name": "assert_element_state",\n  "arguments": {\n    "selector": "h1",\n    "condition": "contains_text",\n    "expected": "Creator Studio"\n  }\n}',
    response: '{\n  "passed": true,\n  "actual": "Creator Studio"\n}'
  },
  {
    name: "record_user_flow",
    category: "devqa",
    description: "Records user interactions and compiles them into clean, deterministic @playwright/test scripts with selector sanitization.",
    schema: '{\n  "action": "\'start\'|\'stop\'|\'status\'",\n  "tabId": "number (optional)"\n}',
    sampleCall: '{\n  "name": "record_user_flow",\n  "arguments": {\n    "action": "start"\n  }\n}',
    response: '{\n  "recording": true,\n  "eventsCount": 0\n}'
  },
  {
    name: "inject_css",
    category: "devqa",
    description: "Dynamically injects custom CSS rules into the live DOM without reloading to test layout adjustments.",
    schema: '{\n  "cssString": "string (required)"\n}',
    sampleCall: '{\n  "name": "inject_css",\n  "arguments": {\n    "cssString": "body { filter: grayscale(0.5); }"\n  }\n}',
    response: '{\n  "success": true,\n  "injected": true\n}'
  },
  {
    name: "toggle_layout_debug_mode",
    category: "devqa",
    description: "Toggles red outlines on all elements in the active browser tab to instantly reveal layout boundaries and margins.",
    schema: "{}",
    sampleCall: '{\n  "name": "toggle_layout_debug_mode",\n  "arguments": {}\n}',
    response: '{\n  "success": true,\n  "debugMode": true\n}'
  },

  // 5. Scraping & Extraction
  {
    name: "extract_structured_data",
    category: "scraping",
    description: "Extracts repeated cards, tables, and product listings into clean typed JSON structures.",
    schema: '{\n  "targetSelector": "string (optional)",\n  "type": "\'auto\'|\'table\'|\'cards\'|\'list\'",\n  "itemSelector": "string (optional)"\n}',
    sampleCall: '{\n  "name": "extract_structured_data",\n  "arguments": {\n    "targetSelector": ".grid",\n    "type": "cards"\n  }\n}',
    response: '[\n  {\n    "title": "Starter Pack",\n    "price": "$29/mo",\n    "cta": "Sign Up"\n  }\n]'
  },
  {
    name: "extract_job_details",
    category: "scraping",
    description: "Intelligently parses ATS platforms (Workday, Greenhouse, Lever) to extract title, company, location, requisition ID, and description.",
    schema: '{\n  "tabId": "number (optional)"\n}',
    sampleCall: '{\n  "name": "extract_job_details",\n  "arguments": {}\n}',
    response: '{\n  "platform": "Workday",\n  "company": "SmartTech",\n  "title": "Senior Frontend Engineer",\n  "location": "Pune, India"\n}'
  },

  // 6. Observability, Diagnostics & State
  {
    name: "get_console_logs",
    category: "observability",
    description: "Streams recent browser console errors, warnings, and log statements directly into your IDE context.",
    schema: "{}",
    sampleCall: '{\n  "name": "get_console_logs",\n  "arguments": {}\n}',
    response: '[\n  {\n    "level": "error",\n    "message": "Uncaught TypeError: Cannot read properties of undefined"\n  }\n]'
  },
  {
    name: "get_network_logs",
    category: "observability",
    description: "Intercepts recent HTTP network requests, status codes, URLs, headers, and payload timings.",
    schema: "{}",
    sampleCall: '{\n  "name": "get_network_logs",\n  "arguments": {}\n}',
    response: '[\n  {\n    "method": "POST",\n    "url": "https://api.creatosaurus.io/v1/auth",\n    "statusCode": 200\n  }\n]'
  },
  {
    name: "get_web_vitals",
    category: "observability",
    description: "Measures Core Web Vitals (LCP, CLS, FCP) and full asset waterfalls directly from Chrome Performance API.",
    schema: "{}",
    sampleCall: '{\n  "name": "get_web_vitals",\n  "arguments": {}\n}',
    response: '{\n  "LCP": "1.24s",\n  "CLS": "0.012",\n  "FCP": "0.82s"\n}'
  },
  {
    name: "run_security_audit",
    category: "observability",
    description: "Scans active tab for insecure forms, unencrypted transmission, and exposed JWTs or API keys stored in LocalStorage.",
    schema: "{}",
    sampleCall: '{\n  "name": "run_security_audit",\n  "arguments": {}\n}',
    response: '{\n  "protocol": "https:",\n  "insecureForms": 0,\n  "vulnerabilities": [\n    {\n      "severity": "HIGH",\n      "type": "JWT_IN_LOCAL_STORAGE",\n      "key": "token"\n    }\n  ]\n}'
  },
  {
    name: "run_accessibility_audit",
    category: "observability",
    description: "Performs WCAG compliance audit checking for missing alt tags, unlabelled buttons, and improper heading hierarchies.",
    schema: "{}",
    sampleCall: '{\n  "name": "run_accessibility_audit",\n  "arguments": {}\n}',
    response: '{\n  "missingAltCount": 0,\n  "unlabelledButtons": 1,\n  "headingErrors": 0\n}'
  },
  {
    name: "get_storage",
    category: "observability",
    description: "Reads all localStorage, sessionStorage, and cookie entries to inspect authentication tokens and persisted state.",
    schema: "{}",
    sampleCall: '{\n  "name": "get_storage",\n  "arguments": {}\n}',
    response: '{\n  "localStorage": { "theme": "dark" },\n  "sessionStorage": {}\n}'
  },
  {
    name: "manage_storage_and_cookies",
    category: "observability",
    description: "Inspects, sets, or clears browser cookies, localStorage, and sessionStorage to easily mock login sessions or reset test state.",
    schema: '{\n  "type": "\'cookie\'|\'local_storage\'|\'session_storage\' (required)",\n  "operation": "\'get\'|\'set\'|\'remove\'|\'clear\' (required)",\n  "name": "string",\n  "value": "string"\n}',
    sampleCall: '{\n  "name": "manage_storage_and_cookies",\n  "arguments": {\n    "type": "local_storage",\n    "operation": "set",\n    "name": "mockUser",\n    "value": "{\\"id\\":1}"\n  }\n}',
    response: '{\n  "success": true,\n  "updated": true\n}'
  },
  {
    name: "mock_network_response",
    category: "observability",
    description: "Intercepts window.fetch calls matching a URL pattern and returns custom mock JSON payloads without a backend.",
    schema: '{\n  "urlPattern": "string (required)",\n  "responseBody": "string (required)",\n  "status": "number (default: 200)"\n}',
    sampleCall: '{\n  "name": "mock_network_response",\n  "arguments": {\n    "urlPattern": "/api/user",\n    "responseBody": "{\\"name\\":\\"Om\\"}"\n  }\n}',
    response: '{\n  "success": true,\n  "mockedPattern": "/api/user"\n}'
  },
  {
    name: "clear_network_mocks",
    category: "observability",
    description: "Removes all registered URL network intercept mocks, restoring standard network execution.",
    schema: "{}",
    sampleCall: '{\n  "name": "clear_network_mocks",\n  "arguments": {}\n}',
    response: '{\n  "success": true,\n  "clearedCount": 1\n}'
  },

  // 7. Reverse Engineering & Codebase Reconstruction
  {
    name: "download_page_html",
    category: "reconstruction",
    description: "Downloads complete page DOM or scopes down to a specific component/feature (e.g. form, modal) with optional tag sanitization.",
    schema: '{\n  "selector": "string (optional)",\n  "clean": "boolean (optional, default: true)",\n  "outputPath": "string (optional)",\n  "tabId": "number (optional)"\n}',
    sampleCall: '{\n  "name": "download_page_html",\n  "arguments": {\n    "selector": "form.create-link-modal",\n    "clean": true,\n    "outputPath": "./create-link-modal.html"\n  }\n}',
    response: '{\n  "success": true,\n  "filePath": "./create-link-modal.html",\n  "bytes": 23842,\n  "scoped": true\n}'
  },
  {
    name: "export_har",
    category: "reconstruction",
    description: "Captures full network activity into standard HAR 1.2 format with request/response payloads, timing waterfalls, and MIME types.",
    schema: '{\n  "outputPath": "string (optional)",\n  "clearAfterExport": "boolean (optional)",\n  "tabId": "number (optional)"\n}',
    sampleCall: '{\n  "name": "export_har",\n  "arguments": {\n    "outputPath": "./network-traffic.har"\n  }\n}',
    response: '{\n  "success": true,\n  "filePath": "./network-traffic.har",\n  "entriesCount": 42\n}'
  },
  {
    name: "download_sources",
    category: "reconstruction",
    description: "Discovers and downloads all in-scope client-side scripts, stylesheets, sourcemaps, images, and fonts with a structured manifest.",
    schema: '{\n  "outputDir": "string (optional)",\n  "types": "array of \'scripts\'|\'styles\'|\'sourcemaps\'|\'images\'",\n  "selector": "string (optional)",\n  "tabId": "number (optional)"\n}',
    sampleCall: '{\n  "name": "download_sources",\n  "arguments": {\n    "outputDir": "./sources",\n    "types": ["scripts", "styles", "sourcemaps"]\n  }\n}',
    response: '{\n  "success": true,\n  "outputDir": "./sources",\n  "manifest": {\n    "scripts": 18,\n    "styles": 4,\n    "sourcemaps": 3\n  }\n}'
  },
  {
    name: "reconstruct_source_tree",
    category: "reconstruction",
    description: "Reconstructs the original frontend project source code (TypeScript, React, Vue, Svelte, CSS) directly from downloaded sourcemap files.",
    schema: '{\n  "inputDir": "string (optional, default: ./downloads/sources)",\n  "outputDir": "string (optional, default: ./reconstructed)"\n}',
    sampleCall: '{\n  "name": "reconstruct_source_tree",\n  "arguments": {\n    "inputDir": "./sources",\n    "outputDir": "./reconstructed"\n  }\n}',
    response: '{\n  "success": true,\n  "totalFiles": 43,\n  "detectedFramework": "React 19 + TypeScript",\n  "outputDir": "./reconstructed"\n}'
  },
  {
    name: "trace_action_network",
    category: "reconstruction",
    description: "Correlates UI actions (clicks, form submits) with the exact outgoing HTTP/XHR/fetch requests, payloads, and response status codes.",
    schema: '{\n  "selector": "string (required)",\n  "action": "\'click\'|\'submit\' (default: \'click\')",\n  "waitDurationMs": "number (default: 2000)",\n  "tabId": "number (optional)"\n}',
    sampleCall: '{\n  "name": "trace_action_network",\n  "arguments": {\n    "selector": "button#save-link",\n    "action": "click",\n    "waitDurationMs": 2000\n  }\n}',
    response: '{\n  "success": true,\n  "requests": [\n    {\n      "method": "POST",\n      "url": "https://linktree.work.gd/api/links",\n      "status": 201,\n      "payload": { "title": "Portfolio", "url": "https://..." }\n    }\n  ]\n}'
  },
  {
    name: "extract_api_endpoints",
    category: "reconstruction",
    description: "Scans client bundles and HAR logs to discover backend API routes, query params, and automatically generates an OpenAPI 3.0 specification.",
    schema: '{\n  "inputPath": "string (optional)",\n  "outputPath": "string (optional, default: ./openapi.json)"\n}',
    sampleCall: '{\n  "name": "extract_api_endpoints",\n  "arguments": {\n    "inputPath": "./sources",\n    "outputPath": "./openapi.json"\n  }\n}',
    response: '{\n  "success": true,\n  "endpointsDiscovered": 21,\n  "openApiFile": "./openapi.json"\n}'
  },
  {
    name: "export_rea_evidence",
    category: "reconstruction",
    description: "Exports live authenticated browser state (DOM, HAR, cookies, storage, endpoints) into the standard REA (Reverse Engineer Anything) Evidence format.",
    schema: '{\n  "outputPath": "string (optional)",\n  "includeStorage": "boolean (optional, default: true)",\n  "tabId": "number (optional)"\n}',
    sampleCall: '{\n  "name": "export_rea_evidence",\n  "arguments": {\n    "outputPath": "./evidence.json"\n  }\n}',
    response: '{\n  "success": true,\n  "schemaVersion": "2.0.0",\n  "evidencePath": "./evidence.json",\n  "bytes": 974128\n}'
  }
];

interface CliCommandDoc {
  name: string;
  category: "reverse-engineering" | "navigation" | "automation" | "qa" | "observability";
  syntax: string;
  example: string;
  description: string;
  badge: string;
  badgeColor: string;
}

const ALL_CLI_COMMANDS: CliCommandDoc[] = [
  // 1. Reverse Engineering & Forensics
  {
    name: "download-sources",
    category: "reverse-engineering",
    syntax: "xtradevpilot download-sources [-o <dir>] [--types scripts,styles,sourcemaps,images] [--selector <sel>] [--no-maps]",
    example: "npx xtradevpilot download-sources -o ./sources",
    description: "Downloads in-scope client-side scripts, stylesheets, sourcemaps, images, and fonts from the active Chrome tab with a structured manifest.",
    badge: "Core REA",
    badgeColor: "text-[#cfbcff] bg-[#cfbcff]/10 border-[#cfbcff]/30"
  },
  {
    name: "reconstruct",
    category: "reverse-engineering",
    syntax: "xtradevpilot reconstruct <inputDir> [-o <outputDir>]",
    example: "npx xtradevpilot reconstruct ./sources -o ./src",
    description: "Unpacks .map sourcemaps, recreates original frontend source tree (React, Vue, Svelte, TypeScript), and detects tech stacks.",
    badge: "Code Recovery",
    badgeColor: "text-emerald-400 bg-emerald-400/10 border-emerald-400/30"
  },
  {
    name: "extract-endpoints",
    category: "reverse-engineering",
    syntax: "xtradevpilot extract-endpoints [dir|file|har] [-o <output.json>]",
    example: "npx xtradevpilot extract-endpoints ./sources -o openapi.json",
    description: "Statically scans JS bundles, HAR captures, or REA Evidence bundles to discover REST API routes and generate OpenAPI 3.0 specs.",
    badge: "OpenAPI 3.0",
    badgeColor: "text-[#22d3ee] bg-[#22d3ee]/10 border-[#22d3ee]/30"
  },
  {
    name: "export-rea",
    category: "reverse-engineering",
    syntax: "xtradevpilot export-rea [-o <path.json>]",
    example: "npx xtradevpilot export-rea -o session-evidence.json",
    description: "Exports live authenticated browser state (DOM, HAR waterfalls, cookies, storage, endpoints) into canonical REA Schema 2.0.0 bundles.",
    badge: "Forensics",
    badgeColor: "text-emerald-400 bg-emerald-400/10 border-emerald-400/30"
  },
  {
    name: "trace-action",
    category: "reverse-engineering",
    syntax: "xtradevpilot trace-action <selector> [--action click|type] [--text <str>] [--wait <ms>]",
    example: 'npx xtradevpilot trace-action "#submit-btn" --action click --wait 2000',
    description: "Dispatches user interaction on target DOM selector and isolates all outgoing HTTP/fetch requests and mutations triggered.",
    badge: "API Correlator",
    badgeColor: "text-[#e7c365] bg-[#e7c365]/10 border-[#e7c365]/30"
  },
  {
    name: "download-html",
    category: "reverse-engineering",
    syntax: "xtradevpilot download-html [-o <path>] [--clean] [--selector <sel>]",
    example: "npx xtradevpilot download-html -o ./page.html --clean",
    description: "Downloads clean outerHTML for the full page or a scoped component, stripping bloated inline SVGs, script tags, and comments.",
    badge: "DOM Export",
    badgeColor: "text-[#cfbcff] bg-[#cfbcff]/10 border-[#cfbcff]/30"
  },
  {
    name: "export-har",
    category: "reverse-engineering",
    syntax: "xtradevpilot export-har [-o <path>] [--clear]",
    example: "npx xtradevpilot export-har -o ./traffic.har",
    description: "Captures full browser network activity into standard HAR 1.2 format with request/response payloads, timing waterfalls, and headers.",
    badge: "Network Log",
    badgeColor: "text-[#22d3ee] bg-[#22d3ee]/10 border-[#22d3ee]/30"
  },

  // 2. Browser Navigation & Tabs
  {
    name: "status",
    category: "navigation",
    syntax: "xtradevpilot status",
    example: "npx xtradevpilot status",
    description: "Checks real-time connection status and ping latency to the Chrome Extension WebSocket bridge (ws://127.0.0.1:42819).",
    badge: "Health",
    badgeColor: "text-emerald-400 bg-emerald-400/10 border-emerald-400/30"
  },
  {
    name: "tabs",
    category: "navigation",
    syntax: "xtradevpilot tabs [--json]",
    example: "npx xtradevpilot tabs",
    description: "Lists all open Chrome tabs with their unique tab IDs, window IDs, page titles, URLs, and active states.",
    badge: "Multi-Tab",
    badgeColor: "text-[#cfbcff] bg-[#cfbcff]/10 border-[#cfbcff]/30"
  },
  {
    name: "open",
    category: "navigation",
    syntax: "xtradevpilot open <url>",
    example: "npx xtradevpilot open https://github.com",
    description: "Opens a brand-new browser tab in Google Chrome and navigates immediately to the specified URL.",
    badge: "Navigation",
    badgeColor: "text-[#22d3ee] bg-[#22d3ee]/10 border-[#22d3ee]/30"
  },
  {
    name: "goto",
    category: "navigation",
    syntax: "xtradevpilot goto <url> [--tab-id <id>]",
    example: "npx xtradevpilot goto https://google.com",
    description: "Navigates the currently active or targeted Chrome tab to a target URL, waiting for DOM readiness.",
    badge: "Navigation",
    badgeColor: "text-[#22d3ee] bg-[#22d3ee]/10 border-[#22d3ee]/30"
  },
  {
    name: "tab-info",
    category: "navigation",
    syntax: "xtradevpilot tab-info [--tab-id <id>]",
    example: "npx xtradevpilot tab-info",
    description: "Extracts metadata for active or targeted tab including viewport dimensions, favicon URL, audible state, and load status.",
    badge: "Metadata",
    badgeColor: "text-[#e7c365] bg-[#e7c365]/10 border-[#e7c365]/30"
  },

  // 3. DOM Interaction & Automation
  {
    name: "dom",
    category: "automation",
    syntax: "xtradevpilot dom [--clean] [--selector <sel>] [-o <path>]",
    example: 'npx xtradevpilot dom --clean --selector "main"',
    description: "Captures live DOM outerHTML. Passing --clean strips heavy SVGs and styles to save up to 94% LLM context tokens.",
    badge: "Context Saver",
    badgeColor: "text-emerald-400 bg-emerald-400/10 border-emerald-400/30"
  },
  {
    name: "click",
    category: "automation",
    syntax: "xtradevpilot click <selector> [--timeout <ms>]",
    example: 'npx xtradevpilot click "button.submit-btn"',
    description: "Simulates a natural mouse click on an element with automatic polling wait and Tailwind selector resilience.",
    badge: "Automation",
    badgeColor: "text-[#cfbcff] bg-[#cfbcff]/10 border-[#cfbcff]/30"
  },
  {
    name: "type",
    category: "automation",
    syntax: "xtradevpilot type <selector> <text> [--timeout <ms>]",
    example: 'npx xtradevpilot type "input[type=\'search\']" "XtraDevPilot"',
    description: "Types text into an input or textarea using React-compatible state setters and input event triggers.",
    badge: "Input",
    badgeColor: "text-[#cfbcff] bg-[#cfbcff]/10 border-[#cfbcff]/30"
  },
  {
    name: "fill",
    category: "automation",
    syntax: "xtradevpilot fill <jsonFile|jsonString>",
    example: "npx xtradevpilot fill form-data.json",
    description: "Batch fills form inputs (text, dropdowns, checkboxes, radios) in a single rapid roundtrip (<200ms).",
    badge: "Form Batch",
    badgeColor: "text-[#22d3ee] bg-[#22d3ee]/10 border-[#22d3ee]/30"
  },
  {
    name: "combobox",
    category: "automation",
    syntax: "xtradevpilot combobox <triggerSelector> <optionText> [--search <query>]",
    example: 'npx xtradevpilot combobox "#country-select" "India"',
    description: "Selects options from modern searchable comboboxes, ARIA custom dropdowns, and headless UI menus.",
    badge: "ARIA Dropdown",
    badgeColor: "text-[#e7c365] bg-[#e7c365]/10 border-[#e7c365]/30"
  },
  {
    name: "upload",
    category: "automation",
    syntax: "xtradevpilot upload <filePath> [--selector <sel>]",
    example: "npx xtradevpilot upload ./resume.pdf",
    description: "Attaches a local file directly into a file input or drag-and-drop zone without OS dialog prompts.",
    badge: "File Attach",
    badgeColor: "text-emerald-400 bg-emerald-400/10 border-emerald-400/30"
  },
  {
    name: "screenshot",
    category: "automation",
    syntax: "xtradevpilot screenshot [-o <path>]",
    example: "npx xtradevpilot screenshot -o ./viewport.png",
    description: "Captures a high-resolution screenshot of the visible browser viewport and saves PNG locally.",
    badge: "Visual Capture",
    badgeColor: "text-[#cfbcff] bg-[#cfbcff]/10 border-[#cfbcff]/30"
  },

  // 4. Deterministic QA & Testing
  {
    name: "assert",
    category: "qa",
    syntax: "xtradevpilot assert <selector> <condition> [expected]",
    example: 'npx xtradevpilot assert "body" is_visible',
    description: "Runs deterministic QA assertions: is_visible, is_hidden, is_enabled, is_disabled, contains_text, has_value, has_attribute.",
    badge: "Deterministic QA",
    badgeColor: "text-emerald-400 bg-emerald-400/10 border-emerald-400/30"
  },
  {
    name: "eval",
    category: "qa",
    syntax: "xtradevpilot eval <javascript>",
    example: 'npx xtradevpilot eval "document.title"',
    description: "Evaluates runtime JavaScript in the page's MAIN execution context (access window globals, Redux stores, Zustand, Pinia).",
    badge: "Main World JS",
    badgeColor: "text-[#22d3ee] bg-[#22d3ee]/10 border-[#22d3ee]/30"
  },
  {
    name: "record",
    category: "qa",
    syntax: "xtradevpilot record <start|stop|status> [-o <script.spec.ts>]",
    example: "npx xtradevpilot record start",
    description: "Records user browser interactions and compiles them into a clean, ready-to-run Playwright test suite.",
    badge: "Playwright",
    badgeColor: "text-[#e7c365] bg-[#e7c365]/10 border-[#e7c365]/30"
  },
  {
    name: "audit",
    category: "qa",
    syntax: "xtradevpilot audit <security|a11y> [--json]",
    example: "npx xtradevpilot audit security",
    description: "Performs instant browser security audits (CSP headers, mixed content, cookies) or WCAG accessibility scans.",
    badge: "Security / A11y",
    badgeColor: "text-red-400 bg-red-400/10 border-red-400/30"
  },

  // 5. Observability & Runtime
  {
    name: "network",
    category: "observability",
    syntax: "xtradevpilot network [--limit <n>]",
    example: "npx xtradevpilot network --limit 20",
    description: "Displays live HTTP/fetch network request log table with methods, status codes, durations, and URLs.",
    badge: "Traffic",
    badgeColor: "text-[#22d3ee] bg-[#22d3ee]/10 border-[#22d3ee]/30"
  },
  {
    name: "console",
    category: "observability",
    syntax: "xtradevpilot console [--limit <n>]",
    example: "npx xtradevpilot console --limit 25",
    description: "Displays recent browser console output (errors, warnings, logs, info messages) with timestamps.",
    badge: "Logs",
    badgeColor: "text-[#e7c365] bg-[#e7c365]/10 border-[#e7c365]/30"
  },
  {
    name: "storage",
    category: "observability",
    syntax: "xtradevpilot storage <local|session|cookie> <get|set|clear|remove> [key] [val]",
    example: "npx xtradevpilot storage local get authToken",
    description: "Inspects and manipulates localStorage, sessionStorage, and browser cookies with full CRUD control.",
    badge: "Storage & State",
    badgeColor: "text-[#cfbcff] bg-[#cfbcff]/10 border-[#cfbcff]/30"
  },
  {
    name: "inject-css",
    category: "observability",
    syntax: "xtradevpilot inject-css <cssString>",
    example: 'npx xtradevpilot inject-css "body { filter: invert(1); }"',
    description: "Injects raw CSS stylesheets into the live tab without triggering a page reload.",
    badge: "CSS Patch",
    badgeColor: "text-[#cfbcff] bg-[#cfbcff]/10 border-[#cfbcff]/30"
  },
  {
    name: "debug-layout",
    category: "observability",
    syntax: "xtradevpilot debug-layout",
    example: "npx xtradevpilot debug-layout",
    description: "Toggles high-contrast red outline bounding box mode to instantly diagnose CSS alignment and overflow flaws.",
    badge: "Visual Debug",
    badgeColor: "text-red-400 bg-red-400/10 border-red-400/30"
  },
  {
    name: "mcp",
    category: "observability",
    syntax: "xtradevpilot mcp",
    example: "npx xtradevpilot mcp",
    description: "Launches the Model Context Protocol (MCP) server over stdio for IDEs (Claude Desktop, Cursor, Antigravity).",
    badge: "MCP Bridge",
    badgeColor: "text-purple-400 bg-purple-400/10 border-purple-400/30"
  },
  {
    name: "init-skill",
    category: "observability",
    syntax: "xtradevpilot init-skill [--target antigravity|cursor|all] [--global]",
    example: "npx xtradevpilot init-skill",
    description: "Initializes the comprehensive XtraDevPilot AI Agent Skill in the current project or globally across all projects.",
    badge: "Agent Skill",
    badgeColor: "text-purple-400 bg-purple-400/10 border-purple-400/30"
  }
];

export default function DocsPage() {
  const [activeSection, setActiveSection] = useState<"installation" | "configuration" | "skill" | "reconstruction" | "cli" | "tools" | "architecture" | "troubleshooting" | "settings">("installation");
  const [toolCategory, setToolCategory] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [cliCategory, setCliCategory] = useState<string>("all");
  const [cliSearchQuery, setCliSearchQuery] = useState("");
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const showToast = (message: string) => {
    setToastMessage(message);
    setTimeout(() => {
      setToastMessage((curr) => (curr === message ? null : curr));
    }, 3000);
  };

  const copyCode = (code: string, key: string, label: string) => {
    navigator.clipboard.writeText(code);
    setCopiedKey(key);
    showToast(`Copied ${label} to clipboard!`);
    setTimeout(() => setCopiedKey(null), 2000);
  };

  const filteredTools = useMemo(() => {
    return ALL_DOC_TOOLS.filter((t) => {
      const matchCat = toolCategory === "all" || t.category === toolCategory;
      const matchQuery =
        t.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        t.description.toLowerCase().includes(searchQuery.toLowerCase());
      return matchCat && matchQuery;
    });
  }, [toolCategory, searchQuery]);

  const filteredCliCommands = useMemo(() => {
    return ALL_CLI_COMMANDS.filter((c) => {
      const matchCat = cliCategory === "all" || c.category === cliCategory;
      const matchQuery =
        c.name.toLowerCase().includes(cliSearchQuery.toLowerCase()) ||
        c.description.toLowerCase().includes(cliSearchQuery.toLowerCase()) ||
        c.syntax.toLowerCase().includes(cliSearchQuery.toLowerCase());
      return matchCat && matchQuery;
    });
  }, [cliCategory, cliSearchQuery]);

  return (
    <div className="selection:bg-[#cfbcff]/30 min-h-screen flex flex-col bg-[#0b0912] text-[#e6e0e9] relative overflow-x-hidden">
      {/* Dynamic WebGL Shader & Cursor Atmosphere */}
      <CyberBackground />

      {/* Top Navbar */}
      <header className="fixed top-0 left-0 w-full z-50 flex justify-between items-center px-6 md:px-12 h-16 glass-panel border-b border-white/10 shadow-[0_12px_45px_rgba(0,0,0,0.7)]">
        <Link href="/" className="flex items-center gap-3 group">
          <div className="relative h-8 w-8 rounded-lg overflow-hidden shadow-md shadow-[#22d3ee]/20 group-hover:scale-105 transition-transform flex items-center justify-center bg-black/40 border border-white/10">
            <img
              src="/xtradevpilot_logo.png"
              alt="Xtra DevPilot Logo"
              className="h-full w-full object-contain p-0.5"
            />
          </div>
          <div className="flex items-center gap-2">
            <span className="text-base sm:text-lg font-bold text-white tracking-tight">
              Xtra DevPilot
            </span>
            <span className="text-[10px] uppercase font-label-mono px-2 py-0.5 bg-[#cfbcff]/15 text-[#cfbcff] rounded-full border border-[#cfbcff]/30 font-semibold tracking-wider">
              Docs
            </span>
          </div>
        </Link>

        <div className="flex items-center gap-3">
          <Link
            href="/"
            className="hidden sm:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-label-mono text-[#cbc4d2] hover:text-white hover:bg-white/5 transition-all"
          >
            <span className="material-symbols-outlined text-sm">home</span>
            Overview
          </Link>

          <a
            href="/xtradevpilot-extension.zip"
            download="xtradevpilot-extension.zip"
            onClick={() => showToast("Downloading XtraDevPilot Chrome Extension ZIP...")}
            className="inline-flex items-center gap-1.5 bg-gradient-to-r from-[#6750a4] via-[#7d65b9] to-[#cfbcff] hover:brightness-110 text-white font-semibold text-xs px-4 py-2 rounded-full shadow-[0_0_20px_rgba(103,80,164,0.4)] transition-all cursor-pointer transform active:scale-95"
          >
            <span className="material-symbols-outlined text-sm">download</span>
            Download Extension
          </a>

          <a
            className="flex items-center gap-1.5 text-xs font-label-mono text-[#cbc4d2] hover:text-white transition-colors px-3 py-1.5 rounded-full hover:bg-white/5"
            href="https://github.com/om0852/XtraDevPilot"
            target="_blank"
            rel="noopener noreferrer"
          >
            <span className="material-symbols-outlined text-sm">terminal</span>
            GitHub
          </a>
        </div>
      </header>

      {/* Sidebar Navigation */}
      <aside className="fixed left-0 top-16 bottom-0 w-[270px] z-40 flex flex-col glass-panel border-r border-white/10">
        <div className="p-5 space-y-4">
          <div className="text-[11px] font-label-mono text-[#cfbcff]/70 uppercase tracking-wider">
            Documentation Menu
          </div>
          <nav className="space-y-1.5">
            {[
              { id: "installation", label: "Installation Guide", icon: "download" },
              { id: "configuration", label: "IDE Configurations", icon: "settings" },
              { id: "skill", label: "AI Agent Skill", icon: "psychology" },
              { id: "reconstruction", label: "Reverse Engineering", icon: "biotech" },
              { id: "cli", label: "DevPilot CLI Suite", icon: "terminal" },
              { id: "tools", label: "40 Tools Reference", icon: "list_alt" },
              { id: "architecture", label: "Protocol & Security", icon: "security" },
              { id: "troubleshooting", label: "Troubleshooting", icon: "build" },
              { id: "settings", label: "Extension Settings", icon: "tune" },
            ].map((item) => (
              <button
                key={item.id}
                onClick={() => setActiveSection(item.id as any)}
                className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl font-label-mono text-xs transition-all text-left cursor-pointer ${
                  activeSection === item.id
                    ? "text-[#cfbcff] bg-[#cfbcff]/15 border border-[#cfbcff]/30 font-bold shadow-[0_0_15px_rgba(207,188,255,0.15)]"
                    : "text-[#cbc4d2] hover:bg-white/5 hover:text-white border border-transparent"
                }`}
              >
                <span className="material-symbols-outlined text-base">{item.icon}</span>
                {item.label}
              </button>
            ))}
          </nav>
        </div>

        <div className="mt-auto p-5 border-t border-white/10 space-y-3">
          <div className="bg-black/40 p-3 rounded-xl border border-white/10 text-[11px] font-label-mono space-y-1">
            <div className="text-white/50 text-[10px]">Local Chrome Bridge:</div>
            <div className="text-emerald-300 font-medium">
              ws://127.0.0.1:42819
            </div>
            <div className="text-[10px] text-white/40">Chrome MV3 WebSocket</div>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <main className="ml-[270px] mt-16 p-8 md:p-12 min-h-[calc(100vh-64px)] flex flex-col relative flex-1 max-w-5xl z-10">
        {/* Section 1: Installation */}
        {activeSection === "installation" && (
          <div className="space-y-10">
            <div>
              <div className="text-xs font-label-mono text-[#cfbcff] uppercase tracking-wider mb-2">
                Getting Started
              </div>
              <h1 className="text-3xl sm:text-4xl font-extrabold text-white">
                Installation Guide
              </h1>
              <p className="text-[#cbc4d2] text-base mt-2 max-w-2xl">
                Set up the two components of Xtra DevPilot: the Chrome extension and the local MCP server.
              </p>
            </div>

            {/* Step 1 */}
            <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-lg font-bold text-white flex items-center gap-2">
                  <span className="w-6 h-6 rounded-full bg-[#cfbcff]/20 text-[#cfbcff] text-xs flex items-center justify-center font-label-mono">
                    1
                  </span>
                  Get the Chrome Extension
                </h3>
                <a
                  href="/xtradevpilot-extension.zip"
                  download="xtradevpilot-extension.zip"
                  className="bg-gradient-to-r from-[#6750a4] via-[#7d65b9] to-[#cfbcff] hover:brightness-110 text-white text-xs font-semibold px-4 py-2 rounded-full flex items-center gap-1.5 cursor-pointer shadow-[0_0_20px_rgba(103,80,164,0.4)] transition-all transform active:scale-95"
                >
                  <span className="material-symbols-outlined text-sm">download</span>
                  Download ZIP
                </a>
              </div>
              <p className="text-xs sm:text-sm text-[#cbc4d2]">
                Choose either the 1-click ZIP download or clone the repository via Git:
              </p>
              <div className="bg-black/50 p-3 rounded border border-white/10 font-label-mono text-xs text-[#cfbcff] flex justify-between items-center">
                <code>git clone https://github.com/om0852/XtraDevPilot.git</code>
                <button
                  onClick={() => copyCode("git clone https://github.com/om0852/XtraDevPilot.git", "git-clone", "git clone command")}
                  className="text-xs text-[#cbc4d2] hover:text-white uppercase"
                >
                  {copiedKey === "git-clone" ? "Copied" : "Copy"}
                </button>
              </div>
            </div>

            {/* Step 2 */}
            <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-4">
              <h3 className="text-lg font-bold text-white flex items-center gap-2">
                <span className="w-6 h-6 rounded-full bg-[#e7c365]/20 text-[#e7c365] text-xs flex items-center justify-center font-label-mono">
                  2
                </span>
                Load Unpacked in Google Chrome
              </h3>
              <ol className="list-decimal pl-6 space-y-2 text-xs sm:text-sm text-[#cbc4d2]">
                <li>Open Chrome and navigate to <code className="text-[#e7c365] bg-white/10 px-1 rounded">chrome://extensions/</code>.</li>
                <li>Turn ON the <strong className="text-white">Developer mode</strong> switch in the top-right corner.</li>
                <li>Click <strong className="text-white">Load unpacked</strong> in the top-left corner.</li>
                <li>Select the <code className="text-[#cfbcff] bg-white/10 px-1 rounded">extension/</code> folder inside the extracted or cloned repository.</li>
                <li>Pin the Xtra DevPilot extension icon to your Chrome toolbar.</li>
              </ol>
            </div>

            {/* Step 3 */}
            <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-lg font-bold text-white flex items-center gap-2">
                  <span className="w-6 h-6 rounded-full bg-[#22d3ee]/20 text-[#22d3ee] text-xs flex items-center justify-center font-label-mono">
                    3
                  </span>
                  Start the Local MCP Server Bridge
                </h3>
                <button
                  onClick={() => copyCode("npx xtradevpilot-mcp", "npx-cmd", "npx command")}
                  className="text-xs text-[#22d3ee] font-label-mono hover:underline cursor-pointer"
                >
                  {copiedKey === "npx-cmd" ? "✔ Copied" : "Copy Command"}
                </button>
              </div>
              <p className="text-xs sm:text-sm text-[#cbc4d2]">
                The server runs locally on port <code className="text-[#cfbcff]">42819</code>. Run this command in any terminal:
              </p>
              <div className="bg-black/50 p-3 rounded border border-white/10 font-label-mono text-xs text-[#cfbcff]">
                <code>npx xtradevpilot-mcp</code>
              </div>
              <p className="text-xs text-[#948e9c]">
                Once started, the Chrome extension popup indicator turns from red to <span className="text-emerald-400 font-semibold">Green (Connected)</span>.
              </p>
            </div>
          </div>
        )}

        {/* Section 2: Configurations */}
        {activeSection === "configuration" && (
          <div className="space-y-10">
            <div>
              <div className="text-xs font-label-mono text-[#cfbcff] uppercase tracking-wider mb-2">
                Setup Guides
              </div>
              <h1 className="text-3xl sm:text-4xl font-extrabold text-white">
                IDE & MCP Client Configurations
              </h1>
              <p className="text-[#cbc4d2] text-base mt-2 max-w-2xl">
                Add Xtra DevPilot to your editor of choice. Works natively with any Model Context Protocol compliant client.
              </p>
            </div>

            {/* Google Antigravity */}
            <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-lg font-bold text-white flex items-center gap-2">
                  <span className="material-symbols-outlined text-[#cfbcff]">view_in_ar</span>
                  Google Antigravity IDE
                </h3>
                <button
                  onClick={() =>
                    copyCode(
                      JSON.stringify(
                        {
                          mcpServers: {
                            xtradevpilot: {
                              command: "node",
                              args: ["c:/Users/salun/OneDrive - smarttech/Desktop/D folder/xtradevpilot/mcp-server/index.js"]
                            }
                          }
                        },
                        null,
                        2
                      ),
                      "antigravity-code",
                      "Antigravity config"
                    )
                  }
                  className="text-xs text-[#cfbcff] font-label-mono hover:underline cursor-pointer"
                >
                  {copiedKey === "antigravity-code" ? "✔ Copied" : "Copy JSON"}
                </button>
              </div>
              <p className="text-xs sm:text-sm text-[#cbc4d2]">
                Configure in your workspace root under <code className="text-[#cfbcff]">.gemini/config/mcp_config.json</code>:
              </p>
              <pre className="bg-black/50 p-4 rounded border border-white/10 font-label-mono text-xs text-[#cbc4d2] overflow-x-auto">
{`{
  "mcpServers": {
    "xtradevpilot": {
      "command": "npx",
      "args": ["-y", "xtradevpilot-mcp"]
    }
  }
}`}
              </pre>
            </div>

            {/* Claude Desktop */}
            <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-lg font-bold text-white flex items-center gap-2">
                  <span className="material-symbols-outlined text-[#e7c365]">chat</span>
                  Claude Desktop
                </h3>
                <button
                  onClick={() =>
                    copyCode(
                      JSON.stringify(
                        {
                          mcpServers: {
                            "xtra-devpilot": {
                              command: "npx",
                              args: ["-y", "xtradevpilot-mcp"]
                            }
                          }
                        },
                        null,
                        2
                      ),
                      "claude-code",
                      "Claude config"
                    )
                  }
                  className="text-xs text-[#e7c365] font-label-mono hover:underline cursor-pointer"
                >
                  {copiedKey === "claude-code" ? "✔ Copied" : "Copy JSON"}
                </button>
              </div>
              <p className="text-xs sm:text-sm text-[#cbc4d2]">
                Add to your Claude Desktop config (<code className="text-[#cfbcff]">%appdata%\Claude\claude_desktop_config.json</code> on Windows, or <code className="text-[#cfbcff]">~/Library/Application Support/Claude/claude_desktop_config.json</code> on macOS):
              </p>
              <pre className="bg-black/50 p-4 rounded border border-white/10 font-label-mono text-xs text-[#cbc4d2] overflow-x-auto">
{`{
  "mcpServers": {
    "xtra-devpilot": {
      "command": "npx",
      "args": ["-y", "xtradevpilot-mcp"]
    }
  }
}`}
              </pre>
            </div>

            {/* Cursor IDE */}
            <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-4">
              <h3 className="text-lg font-bold text-white flex items-center gap-2">
                <span className="material-symbols-outlined text-[#22d3ee]">code</span>
                Cursor IDE
              </h3>
              <ol className="list-decimal pl-6 space-y-2 text-xs sm:text-sm text-[#cbc4d2]">
                <li>Open Cursor settings and select <strong className="text-white">Features &gt; MCP</strong>.</li>
                <li>Click <strong className="text-white">+ Add New MCP Server</strong>.</li>
                <li>Set Name: <code className="text-[#cfbcff]">Xtra DevPilot</code>.</li>
                <li>Set Type: <code className="text-[#cfbcff]">command</code>.</li>
                <li>Set Command: <code className="text-[#cfbcff]">npx -y xtradevpilot-mcp</code>.</li>
                <li>Click Save. A green indicator will verify the connection.</li>
              </ol>
            </div>

            {/* TypeScript SDK */}
            <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-4">
              <h3 className="text-lg font-bold text-white flex items-center gap-2">
                <span className="material-symbols-outlined text-purple-400">dataset</span>
                TypeScript Automation SDK
              </h3>
              <p className="text-xs sm:text-sm text-[#cbc4d2]">
                For CI/CD test automation pipelines and Node.js backend scripts, use the native typed SDK:
              </p>
              <pre className="bg-black/50 p-4 rounded border border-white/10 font-label-mono text-xs text-[#cbc4d2] overflow-x-auto">
{`import { DevPilotClient } from "@xtradevpilot/sdk";

const client = new DevPilotClient({ wsUrl: "ws://127.0.0.1:42819" });
await client.connect();

const dom = await client.getCleanDomSnapshot({ rootSelector: "main" });
console.log(dom);`}
              </pre>
            </div>
          </div>
        )}

        {/* Section: AI Agent Skill */}
        {activeSection === "skill" && (
          <div className="space-y-10">
            <div>
              <div className="flex flex-wrap items-center gap-2 mb-2">
                <span className="text-xs font-label-mono text-[#cfbcff] uppercase tracking-wider">
                  AI Agent Integration
                </span>
                <span className="text-[10px] font-label-mono px-2 py-0.5 rounded-full bg-purple-500/15 text-purple-300 border border-purple-500/30 font-semibold">
                  SKILL.md Spec
                </span>
                <span className="text-[10px] font-label-mono px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 font-semibold">
                  Dual CLI + MCP Compatible
                </span>
              </div>
              <h1 className="text-3xl sm:text-4xl font-extrabold text-white">
                AI Agent Skill (`SKILL.md`)
              </h1>
              <p className="text-[#cbc4d2] text-base mt-2 max-w-2xl">
                Equip your AI pair programmer (Google Antigravity, Cursor, Claude Desktop) with the authoritative knowledge base to drive, automate, inspect, and reverse engineer real web applications.
              </p>
            </div>

            {/* 1-Command Initializer */}
            <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-bold text-white flex items-center gap-2">
                  <span className="material-symbols-outlined text-[#cfbcff]">flash_on</span>
                  1-Click Skill Initializer (CLI)
                </h3>
                <span className="text-[10px] font-label-mono px-2 py-0.5 rounded bg-[#cfbcff]/10 text-[#cfbcff] border border-[#cfbcff]/20">
                  Instant Drop-In
                </span>
              </div>
              <p className="text-xs text-[#cbc4d2]">
                Run this command in any project root to automatically generate the complete agent skill for your IDE:
              </p>
              <div className="grid sm:grid-cols-3 gap-3">
                <div className="bg-black/50 p-3 rounded-lg border border-white/5 space-y-1.5 flex flex-col justify-between">
                  <div>
                    <div className="text-xs font-bold text-white">Antigravity (Workspace)</div>
                    <div className="text-[11px] text-white/50">Writes .agents/skills/xtradevpilot/SKILL.md</div>
                  </div>
                  <button
                    onClick={() => copyCode("npx xtradevpilot init-skill", "init-ag", "Antigravity command")}
                    className="w-full text-left bg-black/60 p-2 rounded text-[11px] font-label-mono text-[#cfbcff] border border-white/10 hover:border-[#cfbcff]/40 transition-colors cursor-pointer"
                  >
                    {copiedKey === "init-ag" ? "✔ Copied" : "npx xtradevpilot init-skill"}
                  </button>
                </div>

                <div className="bg-black/50 p-3 rounded-lg border border-white/5 space-y-1.5 flex flex-col justify-between">
                  <div>
                    <div className="text-xs font-bold text-white">Cursor IDE</div>
                    <div className="text-[11px] text-white/50">Writes .cursor/rules/xtradevpilot.mdc</div>
                  </div>
                  <button
                    onClick={() => copyCode("npx xtradevpilot init-skill --target cursor", "init-cr", "Cursor command")}
                    className="w-full text-left bg-black/60 p-2 rounded text-[11px] font-label-mono text-[#22d3ee] border border-white/10 hover:border-[#22d3ee]/40 transition-colors cursor-pointer"
                  >
                    {copiedKey === "init-cr" ? "✔ Copied" : "npx xtradevpilot init-skill --target cursor"}
                  </button>
                </div>

                <div className="bg-black/50 p-3 rounded-lg border border-white/5 space-y-1.5 flex flex-col justify-between">
                  <div>
                    <div className="text-xs font-bold text-white">Global Machine-Wide</div>
                    <div className="text-[11px] text-white/50">Active across all projects on your machine</div>
                  </div>
                  <button
                    onClick={() => copyCode("npx xtradevpilot init-skill --global", "init-gb", "Global command")}
                    className="w-full text-left bg-black/60 p-2 rounded text-[11px] font-label-mono text-emerald-400 border border-white/10 hover:border-emerald-400/40 transition-colors cursor-pointer"
                  >
                    {copiedKey === "init-gb" ? "✔ Copied" : "npx xtradevpilot init-skill --global"}
                  </button>
                </div>
              </div>
            </div>

            {/* The 10 Superpowers Unlocked Grid */}
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-bold text-white flex items-center gap-2">
                  <span className="material-symbols-outlined text-purple-400">auto_awesome</span>
                  The 10 Operational Superpowers in the Skill
                </h3>
                <span className="text-[10px] font-label-mono text-white/50">Not Just Reverse Engineering</span>
              </div>

              <div className="grid md:grid-cols-2 gap-4">
                <div className="glass-panel p-4 rounded-xl border border-white/10 space-y-1.5">
                  <div className="flex items-center gap-2 text-sm font-bold text-[#cfbcff]">
                    <span className="material-symbols-outlined text-base">compress</span>
                    1. Token Conservation (-94% Tokens)
                  </div>
                  <p className="text-xs text-[#cbc4d2]">
                    Instructs the agent to always use <code className="text-white">get_clean_dom_snapshot</code> or <code className="text-white">npx xtradevpilot dom --clean</code> to strip noisy SVGs and styles, preventing context overflow.
                  </p>
                </div>

                <div className="glass-panel p-4 rounded-xl border border-white/10 space-y-1.5">
                  <div className="flex items-center gap-2 text-sm font-bold text-emerald-400">
                    <span className="material-symbols-outlined text-base">bolt</span>
                    2. Rapid Batch Form Automation (&lt;200ms)
                  </div>
                  <p className="text-xs text-[#cbc4d2]">
                    Avoids slow sequential typing. Uses <code className="text-white">batch_fill_form</code> with synthetic React/Vue prototype setters so form state updates immediately.
                  </p>
                </div>

                <div className="glass-panel p-4 rounded-xl border border-white/10 space-y-1.5">
                  <div className="flex items-center gap-2 text-sm font-bold text-[#22d3ee]">
                    <span className="material-symbols-outlined text-base">dropdown</span>
                    3. Modern Searchable Comboboxes
                  </div>
                  <p className="text-xs text-[#cbc4d2]">
                    Directs the agent to use <code className="text-white">smart_select_combobox</code> for complex Workday, Greenhouse, ARIA comboboxes, and headless UI popovers.
                  </p>
                </div>

                <div className="glass-panel p-4 rounded-xl border border-white/10 space-y-1.5">
                  <div className="flex items-center gap-2 text-sm font-bold text-[#e7c365]">
                    <span className="material-symbols-outlined text-base">upload_file</span>
                    4. Direct File Attachments &amp; Dropzones
                  </div>
                  <p className="text-xs text-[#cbc4d2]">
                    Synthesizes DataTransfer file uploads via <code className="text-white">upload_file</code> or <code className="text-white">upload</code> without triggering OS file dialogues.
                  </p>
                </div>

                <div className="glass-panel p-4 rounded-xl border border-white/10 space-y-1.5">
                  <div className="flex items-center gap-2 text-sm font-bold text-purple-400">
                    <span className="material-symbols-outlined text-base">terminal</span>
                    5. Runtime State &amp; Store Inspection
                  </div>
                  <p className="text-xs text-[#cbc4d2]">
                    Evaluates code in page&apos;s MAIN execution context via <code className="text-white">execute_script</code> to inspect Redux stores (<code className="text-white">window.__REDUX_STORE__</code>), Zustand, and Pinia.
                  </p>
                </div>

                <div className="glass-panel p-4 rounded-xl border border-white/10 space-y-1.5">
                  <div className="flex items-center gap-2 text-sm font-bold text-red-400">
                    <span className="material-symbols-outlined text-base">palette</span>
                    6. Visual CSS Debugging &amp; Hot-Patching
                  </div>
                  <p className="text-xs text-[#cbc4d2]">
                    Previews CSS fixes live with <code className="text-white">inject_css</code> and renders red bounding box outlines with <code className="text-white">toggle_layout_debug_mode</code>.
                  </p>
                </div>

                <div className="glass-panel p-4 rounded-xl border border-white/10 space-y-1.5">
                  <div className="flex items-center gap-2 text-sm font-bold text-emerald-400">
                    <span className="material-symbols-outlined text-base">check_circle</span>
                    7. Deterministic QA &amp; Playwright Synthesis
                  </div>
                  <p className="text-xs text-[#cbc4d2]">
                    Executes deterministic assertions via <code className="text-white">assert_element_state</code> and compiles live user sessions into production-ready Playwright tests.
                  </p>
                </div>

                <div className="glass-panel p-4 rounded-xl border border-white/10 space-y-1.5">
                  <div className="flex items-center gap-2 text-sm font-bold text-[#22d3ee]">
                    <span className="material-symbols-outlined text-base">hub</span>
                    8. Network Interception &amp; Cookie Personas
                  </div>
                  <p className="text-xs text-[#cbc4d2]">
                    Mocks backend fetch responses without servers and performs full CRUD on cookies and storage for instant persona switching.
                  </p>
                </div>

                <div className="glass-panel p-4 rounded-xl border border-white/10 space-y-1.5">
                  <div className="flex items-center gap-2 text-sm font-bold text-[#cfbcff]">
                    <span className="material-symbols-outlined text-base">table_chart</span>
                    9. Universal Web &amp; ATS Scraping
                  </div>
                  <p className="text-xs text-[#cbc4d2]">
                    Extracts dynamic tables, cards, and ATS job descriptions (Workday, Greenhouse, Lever, LinkedIn) into typed JSON structures.
                  </p>
                </div>

                <div className="glass-panel p-4 rounded-xl border border-white/10 space-y-1.5">
                  <div className="flex items-center gap-2 text-sm font-bold text-emerald-400">
                    <span className="material-symbols-outlined text-base">biotech</span>
                    10. Autonomous Reverse Engineering (REA)
                  </div>
                  <p className="text-xs text-[#cbc4d2]">
                    Recovers original TypeScript codebases from sourcemaps, discovers REST routes into OpenAPI 3.0, and packages forensic REA Evidence.
                  </p>
                </div>
              </div>
            </div>

            {/* IDE Setup Tabs */}
            <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-4">
              <h3 className="text-base font-bold text-white flex items-center gap-2">
                <span className="material-symbols-outlined text-[#cfbcff]">settings</span>
                Manual IDE Setup Instructions
              </h3>
              <div className="grid sm:grid-cols-2 gap-4 text-xs font-label-mono">
                <div className="bg-black/50 p-4 rounded-lg border border-white/5 space-y-2">
                  <div className="text-[#cfbcff] font-bold flex items-center gap-2">
                    <span className="material-symbols-outlined text-sm">view_in_ar</span>
                    Google Antigravity
                  </div>
                  <p className="text-[#cbc4d2] text-[11px] leading-relaxed">
                    Create <code className="text-white">.agents/skills/xtradevpilot/SKILL.md</code> in your workspace root, or save globally to <code className="text-white">~/.gemini/config/skills/xtradevpilot/SKILL.md</code>. Antigravity discovers and activates it automatically.
                  </p>
                </div>

                <div className="bg-black/50 p-4 rounded-lg border border-white/5 space-y-2">
                  <div className="text-[#22d3ee] font-bold flex items-center gap-2">
                    <span className="material-symbols-outlined text-sm">code</span>
                    Cursor IDE
                  </div>
                  <p className="text-[#cbc4d2] text-[11px] leading-relaxed">
                    Create <code className="text-white">.cursor/rules/xtradevpilot.mdc</code> or append to your <code className="text-white">.cursorrules</code> file. Include instructions to execute commands via <code className="text-white">npx xtradevpilot &lt;cmd&gt; --json</code>.
                  </p>
                </div>

                <div className="bg-black/50 p-4 rounded-lg border border-white/5 space-y-2">
                  <div className="text-purple-400 font-bold flex items-center gap-2">
                    <span className="material-symbols-outlined text-sm">psychology</span>
                    Claude Desktop
                  </div>
                  <p className="text-[#cbc4d2] text-[11px] leading-relaxed">
                    Add the <code className="text-white">xtradevpilot</code> server entry to <code className="text-white">claude_desktop_config.json</code> with command <code className="text-white">npx -y xtradevpilot-mcp</code> to expose all 40 tools.
                  </p>
                </div>

                <div className="bg-black/50 p-4 rounded-lg border border-white/5 space-y-2">
                  <div className="text-emerald-400 font-bold flex items-center gap-2">
                    <span className="material-symbols-outlined text-sm">terminal</span>
                    Windsurf / VS Code / Roo Code
                  </div>
                  <p className="text-[#cbc4d2] text-[11px] leading-relaxed">
                    Add the CLI workflow to system prompts: tell your agent to use <code className="text-white">npx xtradevpilot &lt;command&gt; --json</code> whenever browser actions or reverse engineering are required.
                  </p>
                </div>
              </div>
            </div>

            {/* Full-text SKILL.md Preview with 1-Click Copy */}
            <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-bold text-white flex items-center gap-2">
                  <span className="material-symbols-outlined text-[#cfbcff] text-base">description</span>
                  Full SKILL.md Content
                </h3>
                <button
                  onClick={() => copyCode(`---\nname: xtradevpilot\ndescription: Definitive expert runbook for controlling, automating, inspecting, debugging, and reverse engineering web pages using Xtra DevPilot in real authenticated Google Chrome. Covers both MCP Tool calling and Universal CLI execution.\n---\n\n# Xtra DevPilot Agent Skill\nConnects to real Google Chrome on ws://127.0.0.1:42819.\n- Token Conservation: Always use get_clean_dom_snapshot or npx xtradevpilot dom --clean (-94% tokens).\n- Form Automation: Use batch_fill_form or npx xtradevpilot fill (<200ms).\n- Comboboxes: Use smart_select_combobox or npx xtradevpilot combobox.\n- File Uploads: Use upload_file or npx xtradevpilot upload.\n- State Stores: Use execute_script or npx xtradevpilot eval for Redux/Zustand in MAIN world.\n- CSS Debugging: Use inject_css or npx xtradevpilot inject-css; toggle_layout_debug_mode.\n- Deterministic QA: Use assert_element_state or npx xtradevpilot assert; record_user_flow.\n- Network & Mocking: Use mock_network_response, get_network_logs, manage_storage_and_cookies.\n- Reverse Engineering: Use download-sources, reconstruct, extract-endpoints, and export-rea.`, "full-skill", "Full SKILL.md")}
                  className="text-xs text-[#cfbcff] font-label-mono hover:underline cursor-pointer flex items-center gap-1"
                >
                  <span className="material-symbols-outlined text-xs">content_copy</span>
                  {copiedKey === "full-skill" ? "✔ Copied Full Skill" : "Copy Full SKILL.md"}
                </button>
              </div>
              <pre className="bg-black/60 p-4 rounded-lg font-label-mono text-xs text-[#cbc4d2] border border-white/5 overflow-x-auto max-h-96">
{`---
name: xtradevpilot
description: >-
  Definitive expert runbook for controlling, automating, inspecting, debugging, and reverse engineering
  web applications using Xtra DevPilot in real authenticated Google Chrome. Covers both MCP Tool calling
  and Universal CLI execution. Use this skill whenever the user or task involves browser interaction,
  form automation, DOM inspection, CSS debugging, deterministic QA, Playwright test generation,
  network mocking, cookie/storage control, web scraping, or full-stack reverse engineering.
---

# Xtra DevPilot — Real-Browser AI Automation & Engineering Runbook

Xtra DevPilot connects your AI agent directly to real, authenticated Google Chrome via WebSocket (ws://127.0.0.1:42819).

## 🚀 Dual Interaction Modes:
- MCP Protocol: call_mcp_tool (Server: xtradevpilot, Tool: ...)
- Shell CLI: run_command ("npx xtradevpilot <cmd> [flags] --json")

## 🌟 10 Core Superpowers:
1. Token Conservation: get_clean_dom_snapshot / npx xtradevpilot dom --clean (-94% tokens)
2. Batch Forms: batch_fill_form / npx xtradevpilot fill (<200ms with React prototype setters)
3. Comboboxes: smart_select_combobox / npx xtradevpilot combobox (Workday, Greenhouse, ARIA)
4. File Uploads: upload_file / npx xtradevpilot upload (DataTransfer injection, no dialogs)
5. State Inspection: execute_script / npx xtradevpilot eval (Redux, Zustand, Pinia in MAIN world)
6. CSS Hot-Patch: inject_css / npx xtradevpilot inject-css; toggle_layout_debug_mode
7. QA & Testing: assert_element_state / npx xtradevpilot assert; record_user_flow (Playwright)
8. Network & Mocking: mock_network_response, get_network_logs, manage_storage_and_cookies
9. Web Scraping: extract_structured_data (tables/cards), extract_job_details (ATS jobs)
10. Reverse Engineering: download-sources, reconstruct, extract-endpoints (OpenAPI 3.0), export-rea`}
              </pre>
            </div>
          </div>
        )}

        {/* Section: Reverse Engineering */}
        {activeSection === "reconstruction" && (
          <div className="space-y-10">
            <div>
              <div className="text-xs font-label-mono text-emerald-300 uppercase tracking-wider mb-2">
                Reverse Engineering Suite
              </div>
              <h1 className="text-3xl sm:text-4xl font-extrabold text-white">
                Web Feature Cloning &amp; Codebase Reconstruction
              </h1>
              <p className="text-[#cbc4d2] text-base mt-2 max-w-2xl">
                End-to-end suite to decompile frontend apps, recover TypeScript source trees, discover hidden API routes, and bridge evidence to REA.
              </p>
            </div>

            {/* Methodology Overview */}
            <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-4">
              <h3 className="text-lg font-bold text-white flex items-center gap-2">
                <span className="material-symbols-outlined text-emerald-400">biotech</span>
                The 5-Step Feature Reverse Engineering Flow
              </h3>
              <p className="text-xs sm:text-sm text-[#cbc4d2] leading-relaxed">
                When you encounter a complex feature (e.g. an interactive modal, multi-step checkout, dashboard widget, or canvas tool) on any authenticated website, you can deconstruct and clone it systematically:
              </p>
              <div className="grid md:grid-cols-2 gap-4 text-xs font-label-mono">
                <div className="bg-black/50 p-4 rounded border border-white/5 space-y-1.5">
                  <div className="text-emerald-400 font-bold">1. Scoped HTML Extraction</div>
                  <div className="text-[#948e9c]">Tool: <code className="text-white">download_page_html</code></div>
                  <div className="text-[#cbc4d2]">Downloads clean outerHTML for just that component, stripping bloated inline SVGs, script tags, and noise.</div>
                </div>
                <div className="bg-black/50 p-4 rounded border border-white/5 space-y-1.5">
                  <div className="text-[#cfbcff] font-bold">2. Client Bundle &amp; Sourcemap Harvesting</div>
                  <div className="text-[#948e9c]">Tool: <code className="text-white">download_sources</code></div>
                  <div className="text-[#cbc4d2]">Crawls DOM script/link tags, discovers matching .map sourcemaps, and archives all assets locally.</div>
                </div>
                <div className="bg-black/50 p-4 rounded border border-white/5 space-y-1.5">
                  <div className="text-[#e7c365] font-bold">3. Sourcemap Codebase Recovery</div>
                  <div className="text-[#948e9c]">Tool: <code className="text-white">reconstruct_source_tree</code></div>
                  <div className="text-[#cbc4d2]">Parses sourcemap JSON, extracts sourcesContent, resolves file paths, and recreates the full pristine src/ directory.</div>
                </div>
                <div className="bg-black/50 p-4 rounded border border-white/5 space-y-1.5">
                  <div className="text-[#22d3ee] font-bold">4. Action-to-API Causality Tracing</div>
                  <div className="text-[#948e9c]">Tool: <code className="text-white">trace_action_network</code></div>
                  <div className="text-[#cbc4d2]">Dispatches a click or submit, listening to the DevTools network stream to isolate the exact HTTP mutations triggered.</div>
                </div>
              </div>
            </div>

            {/* OpenAPI & REA Integration */}
            <div className="grid md:grid-cols-2 gap-6">
              <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-3">
                <h3 className="text-base font-bold text-white flex items-center gap-2">
                  <span className="material-symbols-outlined text-purple-400">dataset</span>
                  OpenAPI 3.0 Generation
                </h3>
                <p className="text-xs text-[#cbc4d2] leading-relaxed">
                  Automatically turns minified JS routes and HAR traffic logs into typed OpenAPI 3.0 specs with query params, payloads, and response status codes.
                </p>
                <div className="bg-black/50 p-3 rounded font-label-mono text-xs text-[#cfbcff]">
                  npx xtradevpilot extract-endpoints ./sources -o openapi.json
                </div>
              </div>

              <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-3">
                <h3 className="text-base font-bold text-white flex items-center gap-2">
                  <span className="material-symbols-outlined text-emerald-400">hub</span>
                  REA Evidence Bridge
                </h3>
                <p className="text-xs text-[#cbc4d2] leading-relaxed">
                  Packages live DOM, HAR network waterfalls, storage, and discovered endpoints into canonical REA Schema 2.0.0 bundles ready for Ghidra and IDA Pro.
                </p>
                <div className="bg-black/50 p-3 rounded font-label-mono text-xs text-emerald-400">
                  npx xtradevpilot export-rea -o session-evidence.json
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Section: DevPilot CLI Suite */}
        {activeSection === "cli" && (
          <div className="space-y-10">
            <div>
              <div className="flex flex-wrap items-center gap-2 mb-2">
                <span className="text-xs font-label-mono text-[#cfbcff] uppercase tracking-wider">
                  CLI Command Reference
                </span>
                <span className="text-[10px] font-label-mono px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 font-semibold">
                  v2.1.0 Live on npm
                </span>
                <span className="text-[10px] font-label-mono px-2 py-0.5 rounded-full bg-[#cfbcff]/15 text-[#cfbcff] border border-[#cfbcff]/30 font-semibold">
                  Dual Aliases: xtradevpilot &amp; devpilot
                </span>
              </div>
              <h1 className="text-3xl sm:text-4xl font-extrabold text-white">
                DevPilot Universal CLI
              </h1>
              <p className="text-[#cbc4d2] text-base mt-2 max-w-2xl">
                Run browser commands, download frontend source code, trace API causality, and run deterministic assertions directly from your terminal or AI shell subagent.
              </p>
            </div>

            {/* Quickstart Installation & Run */}
            <div className="grid md:grid-cols-2 gap-6">
              <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-white flex items-center gap-2">
                    <span className="material-symbols-outlined text-[#cfbcff] text-base">download</span>
                    Global Installation
                  </h3>
                  <button
                    onClick={() => copyCode("npm install -g xtradevpilot", "cli-g", "npm install")}
                    className="text-xs text-[#cfbcff] font-label-mono hover:underline cursor-pointer"
                  >
                    {copiedKey === "cli-g" ? "✔ Copied" : "Copy"}
                  </button>
                </div>
                <p className="text-xs text-[#cbc4d2]">
                  Installs both <code className="text-[#cfbcff]">xtradevpilot</code> and <code className="text-[#cfbcff]">devpilot</code> binaries globally.
                </p>
                <pre className="bg-black/50 p-3 rounded font-label-mono text-xs text-[#cfbcff]">
npm install -g xtradevpilot
                </pre>
              </div>

              <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-white flex items-center gap-2">
                    <span className="material-symbols-outlined text-[#22d3ee] text-base">bolt</span>
                    Zero-Install (npx)
                  </h3>
                  <button
                    onClick={() => copyCode("npx xtradevpilot --help", "cli-npx", "npx command")}
                    className="text-xs text-[#22d3ee] font-label-mono hover:underline cursor-pointer"
                  >
                    {copiedKey === "cli-npx" ? "✔ Copied" : "Copy"}
                  </button>
                </div>
                <p className="text-xs text-[#cbc4d2]">
                  Execute any command instantly without prior installation using npm&apos;s runner.
                </p>
                <pre className="bg-black/50 p-3 rounded font-label-mono text-xs text-[#22d3ee]">
npx xtradevpilot --help
                </pre>
              </div>
            </div>

            {/* 4-Step Reverse Engineering Pipeline */}
            <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-bold text-white flex items-center gap-2">
                  <span className="material-symbols-outlined text-emerald-400">biotech</span>
                  Reverse Engineering &amp; Forensics Pipeline
                </h3>
                <span className="text-[10px] font-label-mono px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-300 border border-emerald-500/20">
                  Standard Recipe
                </span>
              </div>
              <p className="text-xs text-[#cbc4d2] leading-relaxed">
                Execute this 4-step sequence against any open authenticated Chrome tab to unpack its source code, discover backend routes, and export evidence:
              </p>
              <div className="bg-black/60 p-4 rounded-lg font-label-mono text-xs space-y-2 text-[#cbc4d2] border border-white/5 overflow-x-auto">
                <div className="text-white/40"># 1. Harvest all client JavaScript bundles, styles &amp; sourcemaps</div>
                <div className="text-emerald-400 font-semibold">npx xtradevpilot download-sources -o ./sources</div>
                <div className="text-white/40 mt-2"># 2. Reconstruct original React/TypeScript source code from sourcemaps</div>
                <div className="text-[#cfbcff] font-semibold">npx xtradevpilot reconstruct ./sources -o ./src</div>
                <div className="text-white/40 mt-2"># 3. Statically analyze routes &amp; generate OpenAPI 3.0 specification</div>
                <div className="text-[#22d3ee] font-semibold">npx xtradevpilot extract-endpoints ./sources -o openapi.json</div>
                <div className="text-white/40 mt-2"># 4. Export authenticated forensic evidence bundle (HAR, DOM, Cookies, Storage)</div>
                <div className="text-[#e7c365] font-semibold">npx xtradevpilot export-rea -o session-evidence.json</div>
              </div>
            </div>

            {/* Filter & Search Bar for CLI */}
            <div className="flex flex-col sm:flex-row gap-4 justify-between items-center">
              <div className="flex flex-wrap gap-2">
                {[
                  { id: "all", label: `All Commands (${ALL_CLI_COMMANDS.length})` },
                  { id: "reverse-engineering", label: "Reverse Eng (7)" },
                  { id: "navigation", label: "Navigation (5)" },
                  { id: "automation", label: "Automation (7)" },
                  { id: "qa", label: "QA & Testing (4)" },
                  { id: "observability", label: "Observability (5)" },
                ].map((c) => (
                  <button
                    key={c.id}
                    onClick={() => setCliCategory(c.id)}
                    className={`px-3 py-1 rounded text-xs font-label-mono transition-colors cursor-pointer ${
                      cliCategory === c.id
                        ? "bg-[#cfbcff] text-[#381e72] font-bold"
                        : "bg-white/5 text-[#cbc4d2] hover:bg-white/10"
                    }`}
                  >
                    {c.label}
                  </button>
                ))}
              </div>

              <input
                type="text"
                value={cliSearchQuery}
                onChange={(e) => setCliSearchQuery(e.target.value)}
                placeholder="Search CLI commands..."
                className="bg-[#141218] border border-white/15 px-3 py-1.5 rounded text-xs font-label-mono text-white placeholder:text-[#948e9c] focus:outline-none focus:border-[#cfbcff] w-full sm:w-60"
              />
            </div>

            {/* CLI Commands Grid */}
            <div className="grid md:grid-cols-2 gap-6">
              {filteredCliCommands.map((cmd) => (
                <div key={cmd.name} className="glass-panel p-5 rounded-xl border border-white/10 space-y-3 flex flex-col justify-between">
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <span className="material-symbols-outlined text-sm text-[#cfbcff]">terminal</span>
                        <code className="text-sm font-bold text-white font-label-mono">
                          {cmd.name}
                        </code>
                      </div>
                      <span className={`text-[10px] font-label-mono px-2 py-0.5 rounded border ${cmd.badgeColor}`}>
                        {cmd.badge}
                      </span>
                    </div>
                    <p className="text-xs text-[#cbc4d2] leading-relaxed">
                      {cmd.description}
                    </p>
                    <div className="text-[11px] font-label-mono text-white/50 pt-1">
                      <span className="text-white/30">Syntax: </span>
                      <code className="text-white/80">{cmd.syntax}</code>
                    </div>
                  </div>

                  <div className="space-y-1.5 pt-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-label-mono text-white/40 uppercase tracking-wider">Example</span>
                      <button
                        onClick={() => copyCode(cmd.example, `cmd-${cmd.name}`, cmd.name)}
                        className="text-[11px] text-[#cfbcff] font-label-mono hover:underline cursor-pointer flex items-center gap-1"
                      >
                        <span className="material-symbols-outlined text-xs">content_copy</span>
                        {copiedKey === `cmd-${cmd.name}` ? "Copied" : "Copy"}
                      </button>
                    </div>
                    <pre className="bg-black/60 p-2.5 rounded font-label-mono text-xs text-[#cfbcff] border border-white/5 overflow-x-auto">
{cmd.example}
                    </pre>
                  </div>
                </div>
              ))}
            </div>

            {/* Global Options Table */}
            <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-4">
              <h3 className="text-base font-bold text-white flex items-center gap-2">
                <span className="material-symbols-outlined text-[#cfbcff]">tune</span>
                Global Flags &amp; Options
              </h3>
              <p className="text-xs text-[#cbc4d2]">
                These options can be passed to all DevPilot CLI commands:
              </p>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs font-label-mono border-collapse">
                  <thead>
                    <tr className="border-b border-white/10 text-white/60">
                      <th className="py-2 px-3">Flag</th>
                      <th className="py-2 px-3">Type</th>
                      <th className="py-2 px-3">Description</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5 text-[#cbc4d2]">
                    <tr>
                      <td className="py-2.5 px-3 font-bold text-[#cfbcff]">--json</td>
                      <td className="py-2.5 px-3 text-white/40">boolean</td>
                      <td className="py-2.5 px-3">Outputs strictly formatted JSON suitable for AI agents, subagents, and automated pipelines.</td>
                    </tr>
                    <tr>
                      <td className="py-2.5 px-3 font-bold text-[#cfbcff]">--tab-id &lt;id&gt;</td>
                      <td className="py-2.5 px-3 text-white/40">integer</td>
                      <td className="py-2.5 px-3">Targets a specific Chrome tab ID instead of the currently active foreground tab.</td>
                    </tr>
                    <tr>
                      <td className="py-2.5 px-3 font-bold text-[#cfbcff]">-o, --output &lt;path&gt;</td>
                      <td className="py-2.5 px-3 text-white/40">string</td>
                      <td className="py-2.5 px-3">Specifies custom output destination path for files, directories, specs, or bundles.</td>
                    </tr>
                    <tr>
                      <td className="py-2.5 px-3 font-bold text-[#cfbcff]">-s, --selector &lt;sel&gt;</td>
                      <td className="py-2.5 px-3 text-white/40">string</td>
                      <td className="py-2.5 px-3">Scopes DOM extraction, clicks, inputs, or tracing to a specific CSS selector.</td>
                    </tr>
                    <tr>
                      <td className="py-2.5 px-3 font-bold text-[#cfbcff]">-c, --clean</td>
                      <td className="py-2.5 px-3 text-white/40">boolean</td>
                      <td className="py-2.5 px-3">Strips noisy SVG paths, inline styles, and script tags to save up to 94% context tokens.</td>
                    </tr>
                    <tr>
                      <td className="py-2.5 px-3 font-bold text-[#cfbcff]">-t, --timeout &lt;ms&gt;</td>
                      <td className="py-2.5 px-3 text-white/40">number</td>
                      <td className="py-2.5 px-3">Custom timeout in milliseconds for element polling and bridge responses (default: 3000ms).</td>
                    </tr>
                    <tr>
                      <td className="py-2.5 px-3 font-bold text-[#cfbcff]">--no-maps</td>
                      <td className="py-2.5 px-3 text-white/40">boolean</td>
                      <td className="py-2.5 px-3">Skips downloading and searching for .map sourcemaps in <code className="text-white">download-sources</code>.</td>
                    </tr>
                    <tr>
                      <td className="py-2.5 px-3 font-bold text-[#cfbcff]">--clear</td>
                      <td className="py-2.5 px-3 text-white/40">boolean</td>
                      <td className="py-2.5 px-3">Clears buffered network traffic or logs after exporting in <code className="text-white">export-har</code>.</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* Section 3: 40 Tools Reference */}
        {activeSection === "tools" && (
          <div className="space-y-10">
            <div>
              <div className="text-xs font-label-mono text-[#cfbcff] uppercase tracking-wider mb-2">
                API Reference
              </div>
              <h1 className="text-3xl sm:text-4xl font-extrabold text-white">
                All 40 Production MCP Tools
              </h1>
              <p className="text-[#cbc4d2] text-base mt-2 max-w-2xl">
                Every tool is verified live against Google Chrome with deterministic input schemas and typed JSON responses.
              </p>
            </div>

            {/* Filter & Search Bar */}
            <div className="flex flex-col sm:flex-row gap-4 justify-between items-center">
              <div className="flex flex-wrap gap-2">
                {[
                  { id: "all", label: `All (${ALL_DOC_TOOLS.length})` },
                  { id: "reconstruction", label: "Reverse Eng (7)" },
                  { id: "tabs", label: "Tabs (5)" },
                  { id: "inspection", label: "DOM (5)" },
                  { id: "automation", label: "Automation (7)" },
                  { id: "devqa", label: "Dev/QA (5)" },
                  { id: "scraping", label: "Scraping (2)" },
                  { id: "observability", label: "Observability (9)" },
                ].map((c) => (
                  <button
                    key={c.id}
                    onClick={() => setToolCategory(c.id)}
                    className={`px-3 py-1 rounded text-xs font-label-mono transition-colors cursor-pointer ${
                      toolCategory === c.id
                        ? "bg-[#cfbcff] text-[#381e72] font-bold"
                        : "bg-white/5 text-[#cbc4d2] hover:bg-white/10"
                    }`}
                  >
                    {c.label}
                  </button>
                ))}
              </div>

              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search tools..."
                className="bg-[#141218] border border-white/15 px-3 py-1.5 rounded text-xs font-label-mono text-white placeholder:text-[#948e9c] focus:outline-none focus:border-[#cfbcff] w-full sm:w-60"
              />
            </div>

            {/* Tools Detailed List */}
            <div className="space-y-8">
              {filteredTools.map((tool) => (
                <div key={tool.name} className="glass-panel p-6 rounded-xl border border-white/10 space-y-4">
                  <div className="flex items-center justify-between border-b border-white/10 pb-3">
                    <div className="flex items-center gap-3">
                      <code className="text-base font-bold text-white font-label-mono">
                        {tool.name}
                      </code>
                      <span className="text-[10px] uppercase font-label-mono px-2 py-0.5 rounded bg-white/10 text-[#cfbcff]">
                        {tool.category}
                      </span>
                    </div>
                    <button
                      onClick={() => copyCode(tool.name, tool.name, tool.name)}
                      className="text-xs text-[#cfbcff] font-label-mono hover:underline cursor-pointer"
                    >
                      {copiedKey === tool.name ? "✔ Copied" : "Copy Name"}
                    </button>
                  </div>

                  <p className="text-xs sm:text-sm text-[#cbc4d2] leading-relaxed">
                    {tool.description}
                  </p>

                  <div className="grid md:grid-cols-2 gap-4">
                    <div>
                      <div className="text-[11px] font-label-mono text-[#e7c365] mb-1">
                        Input Arguments:
                      </div>
                      <pre className="bg-black/50 p-3 rounded border border-white/5 font-label-mono text-[11px] text-[#cbc4d2] overflow-x-auto">
                        {tool.sampleCall}
                      </pre>
                    </div>
                    <div>
                      <div className="text-[11px] font-label-mono text-emerald-400 mb-1">
                        Expected Return Payload:
                      </div>
                      <pre className="bg-black/50 p-3 rounded border border-white/5 font-label-mono text-[11px] text-[#cbc4d2] overflow-x-auto">
                        {tool.response}
                      </pre>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Section 4: Architecture & Security */}
        {activeSection === "architecture" && (
          <div className="space-y-10">
            <div>
              <div className="text-xs font-label-mono text-[#cfbcff] uppercase tracking-wider mb-2">
                Security & Specs
              </div>
              <h1 className="text-3xl sm:text-4xl font-extrabold text-white">
                Architecture & Privacy Principles
              </h1>
              <p className="text-[#cbc4d2] text-base mt-2 max-w-2xl">
                Built from the ground up for strict enterprise security. Zero cloud telemetry.
              </p>
            </div>

            <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-4">
              <h3 className="text-lg font-bold text-white flex items-center gap-2">
                <span className="material-symbols-outlined text-emerald-400">lock</span>
                Zero-Cloud Residency
              </h3>
              <p className="text-xs sm:text-sm text-[#cbc4d2] leading-relaxed">
                Traditional browser automation frameworks route network payloads through remote cloud clusters. In contrast, Xtra DevPilot establishes an isolated loopback pipe on <code className="text-[#cfbcff]">127.0.0.1:42819</code>. No cookies, DOM trees, internal secrets, or source code packets leave your physical workstation.
              </p>
            </div>

            <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-4">
              <h3 className="text-lg font-bold text-white flex items-center gap-2">
                <span className="material-symbols-outlined text-[#cfbcff]">network_node</span>
                Communication Protocol
              </h3>
              <p className="text-xs sm:text-sm text-[#cbc4d2] leading-relaxed">
                The IDE communicates with the MCP server via standard JSON-RPC over <code className="text-[#cfbcff]">stdio</code>. The MCP server multiplexes requests over a local WebSocket server (<code className="text-[#cfbcff]">ws://127.0.0.1:42819</code>) to the Chrome Manifest V3 service worker, which delegates DOM commands to content scripts.
              </p>
            </div>
          </div>
        )}

        {/* Section 5: Troubleshooting */}
        {activeSection === "troubleshooting" && (
          <div className="space-y-10">
            <div>
              <div className="text-xs font-label-mono text-[#cfbcff] uppercase tracking-wider mb-2">
                Diagnostics
              </div>
              <h1 className="text-3xl sm:text-4xl font-extrabold text-white">
                Troubleshooting & FAQs
              </h1>
              <p className="text-[#cbc4d2] text-base mt-2 max-w-2xl">
                Solutions for common setup hurdles and network edge cases.
              </p>
            </div>

            <div className="space-y-6">
              <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-3">
                <h3 className="text-sm sm:text-base font-bold text-white flex items-center gap-2">
                  <span className="material-symbols-outlined text-[#ffb4ab]">error</span>
                  Extension popup shows red &quot;Disconnected&quot; badge
                </h3>
                <p className="text-xs sm:text-sm text-[#cbc4d2] leading-relaxed">
                  This occurs if the local MCP server is not currently running. Open a terminal and run <code className="text-[#cfbcff]">npx xtradevpilot-mcp</code>. Once the WebSocket server binds to port <code className="text-[#cfbcff]">42819</code>, click the <strong>Reconnect</strong> button in the popup.
                </p>
              </div>

              <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-3">
                <h3 className="text-sm sm:text-base font-bold text-white flex items-center gap-2">
                  <span className="material-symbols-outlined text-[#e7c365]">warning</span>
                  Port 42819 is in use by another process
                </h3>
                <p className="text-xs sm:text-sm text-[#cbc4d2] leading-relaxed">
                  If another Node instance holds port 42819, terminate it using your OS process manager or run:
                </p>
                <div className="bg-black/50 p-2.5 rounded border border-white/5 font-label-mono text-xs text-[#cbc4d2]">
                  <code>Get-Process -Id (Get-NetTCPConnection -LocalPort 42819).OwningProcess | Stop-Process</code>
                </div>
              </div>

              <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-3">
                <h3 className="text-sm sm:text-base font-bold text-white flex items-center gap-2">
                  <span className="material-symbols-outlined text-[#22d3ee]">help</span>
                  Targeting complex Tailwind classes with colons and brackets
                </h3>
                <p className="text-xs sm:text-sm text-[#cbc4d2] leading-relaxed">
                  Xtra DevPilot has built-in selector normalization! You can pass arbitrary classes like <code className="text-[#cfbcff]">span.ml-[10px]</code> or <code className="text-[#cfbcff]">button.group-hover:opacity-100</code> directly without manual backslash escaping.
                </p>
              </div>
            </div>
          </div>
        )}

        {/* Section 6: Settings */}
        {activeSection === "settings" && (
          <div className="space-y-10">
            <div>
              <div className="text-xs font-label-mono text-[#cfbcff] uppercase tracking-wider mb-2">
                Preferences
              </div>
              <h1 className="text-3xl sm:text-4xl font-extrabold text-white">
                Extension Settings
              </h1>
              <p className="text-[#cbc4d2] text-base mt-2 max-w-2xl">
                Configure connection host and recording defaults inside the extension popup.
              </p>
            </div>

            <div className="glass-panel p-6 rounded-xl border border-white/10 space-y-4">
              <h3 className="text-base font-bold text-white">Custom Bridge Host</h3>
              <p className="text-xs sm:text-sm text-[#cbc4d2]">
                If running your MCP client inside WSL, Docker, or a VM, update the target WebSocket URL:
              </p>
              <div className="bg-black/50 p-3 rounded border border-white/5 font-label-mono text-xs text-[#cfbcff]">
                ws://127.0.0.1:42819
              </div>
            </div>
          </div>
        )}
      </main>

      {/* Floating Toast Notification */}
      <div
        className={`fixed bottom-6 right-6 z-[120] flex items-center gap-3 px-4 py-3 bg-[#141218]/95 border border-[#cfbcff]/40 text-white rounded-lg shadow-2xl backdrop-blur-xl transition-all duration-300 ${
          toastMessage ? "opacity-100 translate-y-0 scale-100" : "opacity-0 translate-y-4 scale-95 pointer-events-none"
        }`}
      >
        <span className="material-symbols-outlined text-[#cfbcff] text-xl">info</span>
        <span className="font-label-mono text-xs">{toastMessage}</span>
      </div>
    </div>
  );
}
