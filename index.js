#!/usr/bin/env node
/**
 * interactive_dynamic_agent.js
 * Step-by-step interactive scraper that works with AI on-the-fly
 */

import puppeteer from "puppeteer";
import { MongoClient } from "mongodb";
import fetch from "node-fetch";
import fs from "fs-extra";
import crypto from "crypto";
import path from "path";
import process from "process";

// ---------------- CONFIG ----------------
const MONGO_URI = process.env.MONGO_URI || "mongodb://localhost:27017";
const DB_NAME = process.env.DB_NAME || "scrapper";
const OLLAMA_API = process.env.OLLAMA_API || "http://127.0.0.1:11434/api/chat";
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || "qwen3:latest";
const OUTPUT_DIR = path.resolve("./outputs");
const SESSION_DIR = path.resolve("./sessions");

// ---------------- HELPERS ----------------
const nowTS = () => new Date().toISOString().replace(/[:.]/g, "-");
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

// ---------------- DB ----------------
class DB {
  constructor(uri, dbName) {
    this.client = new MongoClient(uri, { useUnifiedTopology: true });
    this.dbName = dbName;
  }
  async connect() {
    await this.client.connect();
    this.db = this.client.db(this.dbName);
    this.sessions = this.db.collection("sessions");
    this.steps = this.db.collection("steps");
    this.logs = this.db.collection("logs");
    await this.sessions.createIndex({ sessionId: 1 });
    await this.steps.createIndex({ sessionId: 1, stepNumber: 1 });
  }
  async close() {
    await this.client.close();
  }
}

// ---------------- LLM INTERACTION ----------------
async function askAI(messages, context = {}) {
  if (!OLLAMA_API) {
    console.log("No OLLAMA_API configured, manual mode");
    return null;
  }

  const systemPrompt = `You are a web scraping assistant. You work step-by-step:
1. When given a task, start by asking what URL to navigate to
2. After navigation, analyze the DOM snapshot provided
3. Suggest ONE specific action (click element, fill form, wait for element, extract data)
4. Return ONLY a single puppeteer command or small code snippet
5. No explanations, just the code to execute

Current context: ${JSON.stringify(context, null, 2)}`;

  try {
    const res = await fetch(OLLAMA_API, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        messages: [{ role: "system", content: systemPrompt }, ...messages],
        stream: false,
      }),
      timeout: 30000,
    });

    if (!res.ok) throw new Error(`AI API error ${res.status}`);
    const json = await res.json();
    return json.message?.content || json.response || "No response";
  } catch (e) {
    console.error("AI call failed:", e.message);
    return null;
  }
}

// ---------------- DOM SNAPSHOT ----------------
async function getDOMSnapshot(page, maxElements = 50) {
  try {
    const snapshot = await page.evaluate((max) => {
      const elements = Array.from(document.querySelectorAll("*"))
        .slice(0, max)
        .map((el) => ({
          tag: el.tagName.toLowerCase(),
          id: el.id || null,
          classes: el.className || null,
          text: (el.textContent || "").trim().slice(0, 100),
          href: el.href || null,
          src: el.src || null,
          value: el.value || null,
          placeholder: el.placeholder || null,
          visible: el.offsetParent !== null,
        }))
        .filter(
          (el) => el.visible && (el.text || el.href || el.src || el.value)
        );

      return {
        url: window.location.href,
        title: document.title,
        elements: elements,
        forms: Array.from(document.forms).map((f) => ({
          action: f.action,
          method: f.method,
          inputs: Array.from(f.elements).map((inp) => ({
            name: inp.name,
            type: inp.type,
            placeholder: inp.placeholder,
          })),
        })),
      };
    }, maxElements);

    return snapshot;
  } catch (e) {
    console.error("DOM snapshot failed:", e.message);
    return { url: "unknown", title: "unknown", elements: [], forms: [] };
  }
}

// ---------------- INTERACTIVE SESSION ----------------
class ScrapingSession {
  constructor(db, sessionId, initialPrompt) {
    this.db = db;
    this.sessionId = sessionId;
    this.initialPrompt = initialPrompt;
    this.stepNumber = 0;
    this.conversation = [];
    this.collectedData = [];
    this.browser = null;
    this.page = null;
  }

  async start() {
    console.log(`\n=== Starting session ${this.sessionId} ===`);
    console.log(`Task: ${this.initialPrompt}\n`);

    await fs.ensureDir(SESSION_DIR);

    // Launch browser
    this.browser = await puppeteer.launch({
      headless: false,
      args: ["--no-sandbox", "--disable-web-security"],
      defaultViewport: { width: 1280, height: 720 },
    });

    this.page = await this.browser.newPage();
    await this.page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
    );

    // Save initial session
    await this.db.sessions.insertOne({
      sessionId: this.sessionId,
      prompt: this.initialPrompt,
      startedAt: new Date(),
      status: "running",
    });

    // Start the interactive loop
    await this.interactiveLoop();
  }

  async interactiveLoop() {
    const maxSteps = 20;

    // First, ask AI what to do with the prompt
    this.conversation.push({
      role: "user",
      content: `Task: ${this.initialPrompt}\nWhat should I do first?`,
    });

    while (this.stepNumber < maxSteps) {
      this.stepNumber++;
      console.log(`\n--- Step ${this.stepNumber} ---`);

      // Get current page state
      const currentSnapshot = await getDOMSnapshot(this.page);
      console.log(`Current URL: ${currentSnapshot.url}`);
      console.log(`Page title: ${currentSnapshot.title}`);

      // Build context for AI
      const context = {
        stepNumber: this.stepNumber,
        currentUrl: currentSnapshot.url,
        pageTitle: currentSnapshot.title,
        elementCount: currentSnapshot.elements.length,
        hasforms: currentSnapshot.forms.length > 0,
      };

      // Ask AI for next action
      const aiResponse = await askAI([...this.conversation], context);

      if (!aiResponse) {
        console.log("AI not available, manual mode");
        console.log("Available elements:");
        currentSnapshot.elements.slice(0, 10).forEach((el, i) => {
          console.log(
            `${i}: ${el.tag}${el.id ? "#" + el.id : ""}${
              el.classes ? "." + el.classes.split(" ")[0] : ""
            } - ${el.text.slice(0, 50)}`
          );
        });
        break;
      }

      console.log("AI suggests:", aiResponse);

      // Try to execute AI's suggestion
      const success = await this.executeAISuggestion(
        aiResponse,
        currentSnapshot
      );

      // Record this step
      await this.recordStep(aiResponse, currentSnapshot, success);

      // Update conversation
      this.conversation.push({ role: "assistant", content: aiResponse });

      if (success) {
        // Get new DOM state after action
        const newSnapshot = await getDOMSnapshot(this.page);
        this.conversation.push({
          role: "user",
          content: `Action completed. New page state: URL=${newSnapshot.url}, Elements=${newSnapshot.elements.length}. What's next?`,
        });

        // Check if we should continue or if task is complete
        if (this.shouldFinish(aiResponse, newSnapshot)) {
          console.log("Task appears to be complete!");
          break;
        }
      } else {
        this.conversation.push({
          role: "user",
          content: `Action failed. Current state unchanged. Try a different approach.`,
        });
      }

      // Small delay between steps
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    await this.finish();
  }

  async executeAISuggestion(suggestion, domSnapshot) {
    try {
      // Clean the suggestion to extract just the code
      let code = suggestion.trim();

      // Remove markdown code blocks
      const codeMatch = code.match(/```(?:javascript|js)?\n?([\s\S]*?)```/);
      if (codeMatch) {
        code = codeMatch[1].trim();
      }

      // Common patterns we can execute
      if (code.includes("page.goto(")) {
        const urlMatch = code.match(/page\.goto\(['"](.*?)['"]/);
        if (urlMatch) {
          console.log(`Navigating to: ${urlMatch[1]}`);
          await this.page.goto(urlMatch[1], { waitUntil: "networkidle2" });
          return true;
        }
      }

      if (code.includes("page.click(")) {
        const selectorMatch = code.match(/page\.click\(['"](.*?)['"]/);
        if (selectorMatch) {
          console.log(`Clicking: ${selectorMatch[1]}`);
          await this.page.click(selectorMatch[1]);
          await this.page.waitForTimeout(2000);
          return true;
        }
      }

      if (code.includes("page.type(")) {
        const typeMatch = code.match(
          /page\.type\(['"](.*?)['"],\s*['"](.*?)['"]/
        );
        if (typeMatch) {
          console.log(`Typing in ${typeMatch[1]}: ${typeMatch[2]}`);
          await this.page.type(typeMatch[1], typeMatch[2]);
          return true;
        }
      }

      if (code.includes("page.waitForSelector(")) {
        const waitMatch = code.match(/page\.waitForSelector\(['"](.*?)['"]/);
        if (waitMatch) {
          console.log(`Waiting for: ${waitMatch[1]}`);
          await this.page.waitForSelector(waitMatch[1], { timeout: 10000 });
          return true;
        }
      }

      // Try to extract data if code looks like extraction
      if (
        code.includes("page.evaluate") ||
        code.includes("$eval") ||
        code.includes("$eval") ||
        suggestion.toLowerCase().includes("extract") ||
        suggestion.toLowerCase().includes("scrape")
      ) {
        console.log("🔍 Executing data extraction...");

        const result = await this.page.evaluate(() => {
          const products = [];

          // Strategy 1: Look for common product containers
          const productSelectors = [
            ".product",
            ".product-item",
            ".product-card",
            ".item",
            ".listing",
            "[data-product]",
            ".product-container",
            ".product-wrapper",
            ".grid-item",
            ".card",
            ".tile",
          ];

          for (const selector of productSelectors) {
            const containers = document.querySelectorAll(selector);
            if (containers.length > 0) {
              containers.forEach((container) => {
                // Look for title
                const titleSelectors = [
                  ".title",
                  ".product-title",
                  ".name",
                  ".product-name",
                  "h1",
                  "h2",
                  "h3",
                  "h4",
                  ".heading",
                  "a[title]",
                ];
                let title = "";
                for (const tSelector of titleSelectors) {
                  const titleEl = container.querySelector(tSelector);
                  if (titleEl && titleEl.textContent.trim()) {
                    title = titleEl.textContent.trim();
                    break;
                  }
                }

                // Look for price
                const priceSelectors = [
                  ".price",
                  ".product-price",
                  ".cost",
                  ".amount",
                  ".rate",
                  '[class*="price"]',
                  '[class*="cost"]',
                  "[data-price]",
                ];
                let price = "";
                for (const pSelector of priceSelectors) {
                  const priceEl = container.querySelector(pSelector);
                  if (priceEl && priceEl.textContent.trim()) {
                    price = priceEl.textContent.trim();
                    break;
                  }
                }

                if (title || price) {
                  products.push({
                    title: title || "No title",
                    price: price || "No price",
                    url: window.location.href,
                    timestamp: new Date().toISOString(),
                  });
                }
              });

              if (products.length > 0) break; // Found products, stop trying other selectors
            }
          }

          // Strategy 2: If no products found, try generic extraction
          if (products.length === 0) {
            const allElements = Array.from(document.querySelectorAll("*"))
              .filter(
                (el) => el.textContent && el.textContent.trim().length > 0
              )
              .filter((el) => el.offsetParent !== null) // visible elements
              .slice(0, 100);

            allElements.forEach((el) => {
              const text = el.textContent.trim();
              if (
                text.match(/₹|$|€|£|\d+[.,]\d+/) ||
                text.match(/price|cost|rate/i)
              ) {
                products.push({
                  title: text.slice(0, 100),
                  price:
                    text.match(/₹[\d,.]+ ?|[$€£]\d+[.,]?\d*/)?.[0] ||
                    "Check manually",
                  selector:
                    el.tagName.toLowerCase() +
                    (el.className ? "." + el.className.split(" ")[0] : ""),
                  url: window.location.href,
                  timestamp: new Date().toISOString(),
                });
              }
            });
          }

          return products.slice(0, 50); // Limit to 50 items
        });

        if (result && result.length > 0) {
          this.collectedData.push(...result);
          console.log(`✅ Extracted ${result.length} product items`);
          result.slice(0, 3).forEach((item, i) => {
            console.log(`   ${i + 1}. ${item.title} - ${item.price}`);
          });
          await this.saveCollectedData();
          return true;
        } else {
          console.log("⚠️  No products found with extraction");
          return false;
        }
      }

      // If we can't parse the suggestion, try to evaluate it directly (dangerous but useful)
      console.log("Trying direct evaluation...");
      const evalResult = await this.page.evaluate((codeStr) => {
        try {
          return eval(codeStr);
        } catch (e) {
          return { error: e.message };
        }
      }, code);

      console.log("Eval result:", evalResult);
      return !evalResult?.error;
    } catch (e) {
      console.error("Execution failed:", e.message);
      return false;
    }
  }

  shouldFinish(lastAction, domSnapshot) {
    // Simple heuristics to determine if task is complete
    if (
      this.collectedData.length > 0 &&
      lastAction.toLowerCase().includes("extract")
    ) {
      return true;
    }

    if (
      lastAction.toLowerCase().includes("complete") ||
      lastAction.toLowerCase().includes("done")
    ) {
      return true;
    }

    return false;
  }

  async recordStep(action, domSnapshot, success) {
    const step = {
      sessionId: this.sessionId,
      stepNumber: this.stepNumber,
      action,
      success,
      timestamp: new Date(),
      url: domSnapshot.url,
      pageTitle: domSnapshot.title,
      elementCount: domSnapshot.elements.length,
    };

    await this.db.steps.insertOne(step);

    // Save detailed snapshot to file
    const snapshotFile = path.join(
      SESSION_DIR,
      `${this.sessionId}-step-${this.stepNumber}.json`
    );
    await fs.writeJson(snapshotFile, { step, domSnapshot }, { spaces: 2 });
  }

  async saveCollectedData() {
    if (this.collectedData.length === 0) return;

    await fs.ensureDir(OUTPUT_DIR);

    // Save JSON
    const jsonFile = path.join(OUTPUT_DIR, `${this.sessionId}-${nowTS()}.json`);
    await fs.writeJson(
      jsonFile,
      {
        sessionId: this.sessionId,
        prompt: this.initialPrompt,
        collectedAt: new Date(),
        data: this.collectedData,
      },
      { spaces: 2 }
    );

    // Save CSV if requested
    if (this.initialPrompt.toLowerCase().includes("csv")) {
      const csvFile = path.join(OUTPUT_DIR, `${this.sessionId}-${nowTS()}.csv`);
      const csvContent = this.convertToCSV(this.collectedData);
      await fs.writeFile(csvFile, csvContent, "utf8");
      console.log(
        `💾 Saved ${this.collectedData.length} items to ${csvFile} (CSV format)`
      );
    }

    console.log(`💾 Saved ${this.collectedData.length} items to ${jsonFile}`);
  }

  convertToCSV(data) {
    if (!data || data.length === 0) return "";

    // Get all possible keys
    const allKeys = new Set();
    data.forEach((item) =>
      Object.keys(item).forEach((key) => allKeys.add(key))
    );
    const headers = Array.from(allKeys);

    // Create CSV content
    const csvRows = [];
    csvRows.push(headers.map((h) => `"${h}"`).join(","));

    data.forEach((item) => {
      const row = headers.map((header) => {
        const value = item[header] || "";
        return `"${String(value).replace(/"/g, '""')}"`;
      });
      csvRows.push(row.join(","));
    });

    return csvRows.join("\n");
  }

  async finish() {
    console.log("\n=== Session Complete ===");
    console.log(`Total steps: ${this.stepNumber}`);
    console.log(`Data collected: ${this.collectedData.length} items`);

    await this.saveCollectedData();

    // Update session status
    await this.db.sessions.updateOne(
      { sessionId: this.sessionId },
      {
        $set: {
          status: "completed",
          completedAt: new Date(),
          totalSteps: this.stepNumber,
          dataCount: this.collectedData.length,
        },
      }
    );

    if (this.browser) {
      await this.browser.close();
    }
  }
}

// ---------------- MAIN ----------------
async function main() {
  const args = process.argv.slice(2);
  const prompt =
    args.find((arg) => !arg.startsWith("--")) || process.env.PROMPT || "";

  if (!prompt) {
    console.log(
      "Usage: node interactive_dynamic_agent.js 'your scraping task'"
    );
    console.log("   or: PROMPT='your task' node interactive_dynamic_agent.js");
    process.exit(1);
  }

  const sessionId = sha256(prompt + Date.now()).slice(0, 12);
  const db = new DB(MONGO_URI, DB_NAME);

  try {
    await db.connect();
    const session = new ScrapingSession(db, sessionId, prompt);
    await session.start();
  } catch (e) {
    console.error("Fatal error:", e);
    process.exit(1);
  } finally {
    await db.close();
  }
}

// CLI execution
(async () => {
  const args = process.argv.slice(2);
  console.log("args: ", args);
  let prompt = "";
  let force = false;

  // Parse arguments
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--prompt" && args[i + 1]) {
      prompt = args[i + 1];
      i++;
    } else if (arg.startsWith("--prompt=")) {
      prompt = arg.split("=")[1];
    } else if (arg.startsWith("--prompt")) {
      // Handle --prompt'text' format
      prompt = arg.replace(/^--prompt['"]?/, "").replace(/['"]$/, "");
    } else if (arg === "--force-regenerate" || arg === "--force") {
      force = true;
    } else if (!arg.startsWith("--") && !prompt) {
      prompt = arg;
    }
  }
  console.log("prompt: ", prompt);

  // Also check environment
  if (!prompt) {
    prompt = process.env.PROMPT || "";
  }

  if (!prompt) {
    console.log("❌ No prompt provided!");
    console.log("\nUsage:");
    console.log("  node index.js --prompt 'your scraping task'");
    console.log("  node index.js --prompt='your scraping task'");
    console.log("  node index.js 'your scraping task'");
    console.log("  PROMPT='your task' node index.js");
    console.log("\nExample:");
    console.log(
      "  node index.js --prompt 'scrape https://example.com for product titles and prices'"
    );
    process.exit(1);
  }

  console.log(`🚀 Starting scraper with task: "${prompt}"`);
  if (force) console.log("🔄 Force mode enabled");

  const sessionId = sha256(prompt + Date.now()).slice(0, 12);
  const db = new DB(MONGO_URI, DB_NAME);

  try {
    await db.connect();
    console.log("✅ Connected to database");
    const session = new ScrapingSession(db, sessionId, prompt);
    await session.start();
    console.log("✅ Session completed successfully");
    // process.exit(0);
  } catch (e) {
    console.error("❌ Fatal error:", e.message);
    // process.exit(1);
  } finally {
    try {
      await db.close();
    } catch (e) {
      // Ignore close errors
    }
    process.exit(0);
  }
})();
