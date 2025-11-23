#!/usr/bin/env node
/**
 * truly_dynamic_agent.js
 * Pure AI-driven scraper with zero hardcoded assumptions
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
    await this.sessions.createIndex({ sessionId: 1 });
    await this.steps.createIndex({ sessionId: 1, stepNumber: 1 });
  }
  async close() {
    await this.client.close();
  }
}

// ---------------- AI INTERACTION ----------------
async function askAI(conversation, pageContext) {
  if (!OLLAMA_API) return null;

  const systemPrompt = `You are an autonomous web scraping agent. You work step by step to accomplish ANY task.

RULES:
1. You see the current page state and decide the NEXT SINGLE ACTION
2. You can navigate, click, type, wait, or extract data
3. For extraction, you analyze the DOM and write JavaScript to get what the user wants
4. NO ASSUMPTIONS - work with what you actually see
5. Output ONLY executable code, no explanations

Available actions:
- page.goto('url')
- page.click('selector') 
- page.type('selector', 'text')
- page.waitForSelector('selector')
- page.evaluate(() => { /* extraction code */ })
- page.screenshot({ path: 'filename.png' })

Current page context:
${JSON.stringify(pageContext, null, 2)}`;

  try {
    const res = await fetch(OLLAMA_API, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        messages: [{ role: "system", content: systemPrompt }, ...conversation],
        stream: false,
      }),
    });

    if (!res.ok) throw new Error(`AI API error ${res.status}`);
    const json = await res.json();
    return json.message?.content || json.response || null;
  } catch (e) {
    console.error("🤖 AI call failed:", e.message);
    return null;
  }
}

// ---------------- DYNAMIC PAGE ANALYZER ----------------
async function analyzePage(page) {
  const analysis = await page.evaluate(() => {
    // Get ALL visible interactive elements
    const elements = Array.from(document.querySelectorAll("*"))
      .filter((el) => {
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          rect.width > 0 &&
          rect.height > 0 &&
          rect.top < window.innerHeight &&
          rect.bottom > 0
        );
      })
      .map((el) => {
        const rect = el.getBoundingClientRect();
        const computedStyle = window.getComputedStyle(el);

        return {
          tag: el.tagName.toLowerCase(),
          id: el.id || null,
          classes: el.className
            ? el.className.split(" ").filter((c) => c.length > 0)
            : [],
          text: el.textContent?.trim().slice(0, 200) || "",
          href: el.href || null,
          src: el.src || null,
          type: el.type || null,
          name: el.name || null,
          value: el.value || null,
          placeholder: el.placeholder || null,
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          clickable:
            el.tagName.toLowerCase() === "a" ||
            el.tagName.toLowerCase() === "button" ||
            el.onclick !== null ||
            computedStyle.cursor === "pointer" ||
            el.getAttribute("role") === "button",
          hasText: (el.textContent?.trim().length || 0) > 0,
          selector: generateSelector(el),
        };
      })
      .filter(
        (el) => el.hasText || el.clickable || el.href || el.src || el.type
      )
      .slice(0, 100); // Limit to prevent overwhelm

    function generateSelector(element) {
      if (element.id) return `#${element.id}`;

      let selector = element.tagName.toLowerCase();
      if (element.className) {
        const classes = element.className
          .split(" ")
          .filter((c) => c.length > 0);
        if (classes.length > 0) selector += `.${classes[0]}`;
      }

      // Try to make it more specific if needed
      const parent = element.parentElement;
      if (parent && !element.id) {
        const siblings = Array.from(parent.children).filter(
          (child) =>
            child.tagName === element.tagName &&
            child.className === element.className
        );
        if (siblings.length > 1) {
          const index = siblings.indexOf(element);
          selector += `:nth-child(${index + 1})`;
        }
      }

      return selector;
    }

    return {
      url: window.location.href,
      title: document.title,
      elements: elements,
      totalElements: document.querySelectorAll("*").length,
      hasForm: document.forms.length > 0,
      hasInputs:
        document.querySelectorAll("input, textarea, select").length > 0,
      hasLinks: document.querySelectorAll("a[href]").length > 0,
      bodyText: document.body.textContent?.slice(0, 1000) || "",
    };
  });

  return analysis;
}

// ---------------- DYNAMIC CODE EXECUTOR ----------------
async function executeAICode(code, page) {
  try {
    // Clean the code
    let cleanCode = code.trim();

    // Remove markdown if present
    const codeMatch = cleanCode.match(
      /```(?:javascript|js)?\s*([\s\S]*?)\s*```/
    );
    if (codeMatch) cleanCode = codeMatch[1].trim();

    // Remove any leading/trailing quotes
    cleanCode = cleanCode.replace(/^["']|["']$/g, "");

    console.log(`🔧 Executing: ${cleanCode.slice(0, 100)}...`);

    // Execute the code in the page context
    const result = await page.evaluate((codeStr) => {
      try {
        return eval(`(async () => { ${codeStr} })()`);
      } catch (error) {
        return { error: error.message };
      }
    }, cleanCode);

    return { success: !result?.error, result, error: result?.error };
  } catch (error) {
    // Try direct page methods
    try {
      if (code.includes("page.goto(")) {
        const urlMatch = code.match(/page\.goto\(['"`](.*?)['"`]/);
        if (urlMatch) {
          await page.goto(urlMatch[1], {
            waitUntil: "networkidle2",
            timeout: 30000,
          });
          return { success: true, result: `Navigated to ${urlMatch[1]}` };
        }
      }

      if (code.includes("page.click(")) {
        const selectorMatch = code.match(/page\.click\(['"`](.*?)['"`]/);
        if (selectorMatch) {
          await page.click(selectorMatch[1]);
          await page.waitForTimeout(1000);
          return { success: true, result: `Clicked ${selectorMatch[1]}` };
        }
      }

      if (code.includes("page.type(")) {
        const typeMatch = code.match(
          /page\.type\(['"`](.*?)['"`],\s*['"`](.*?)['"`]/
        );
        if (typeMatch) {
          await page.type(typeMatch[1], typeMatch[2]);
          return {
            success: true,
            result: `Typed "${typeMatch[2]}" in ${typeMatch[1]}`,
          };
        }
      }

      if (code.includes("page.waitForSelector(")) {
        const waitMatch = code.match(/page\.waitForSelector\(['"`](.*?)['"`]/);
        if (waitMatch) {
          await page.waitForSelector(waitMatch[1], { timeout: 10000 });
          return { success: true, result: `Waited for ${waitMatch[1]}` };
        }
      }

      if (code.includes("page.evaluate(")) {
        const evalResult = await eval(
          `(async () => { return await ${code}; })()`
        );
        return { success: true, result: evalResult };
      }
    } catch (e) {
      return { success: false, error: e.message };
    }

    return { success: false, error: error.message };
  }
}

// ---------------- MAIN SESSION ----------------
class DynamicSession {
  constructor(db, sessionId, userTask) {
    this.db = db;
    this.sessionId = sessionId;
    this.userTask = userTask;
    this.conversation = [];
    this.stepNumber = 0;
    this.extractedData = [];
    this.browser = null;
    this.page = null;
  }

  async start() {
    console.log(`\n🚀 Starting dynamic session: ${this.sessionId}`);
    console.log(`📝 Task: ${this.userTask}\n`);

    await fs.ensureDir(SESSION_DIR);
    await fs.ensureDir(OUTPUT_DIR);

    this.browser = await puppeteer.launch({
      headless: false,
      args: [
        "--no-sandbox",
        "--disable-web-security",
        "--disable-features=VizDisplayCompositor",
      ],
      defaultViewport: { width: 1280, height: 720 },
    });

    this.page = await this.browser.newPage();
    await this.page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    );

    // Initial conversation
    this.conversation.push({
      role: "user",
      content: `Task: ${this.userTask}\n\nI need you to help me accomplish this step by step. What should be the first action?`,
    });

    await this.runLoop();
  }

  async runLoop() {
    const maxSteps = 25;

    while (this.stepNumber < maxSteps) {
      this.stepNumber++;
      console.log(`\n--- Step ${this.stepNumber} ---`);

      // Analyze current page
      const pageContext = await analyzePage(this.page);
      console.log(`📍 Current: ${pageContext.url}`);
      console.log(`📊 Elements found: ${pageContext.elements.length}`);

      // Ask AI what to do
      const aiResponse = await askAI(this.conversation, pageContext);
      if (!aiResponse) {
        console.log("❌ AI not available, stopping");
        break;
      }

      console.log(`🤖 AI suggests: ${aiResponse.slice(0, 150)}...`);

      // Execute AI's suggestion
      const execution = await executeAICode(aiResponse, this.page);

      // Record step
      await this.recordStep(aiResponse, pageContext, execution);

      if (execution.success) {
        console.log(
          `✅ Success: ${
            execution.result?.toString?.().slice(0, 100) || "Action completed"
          }`
        );

        // Check if we got data
        if (execution.result && Array.isArray(execution.result)) {
          this.extractedData.push(...execution.result);
          console.log(`📦 Collected ${execution.result.length} items`);
        } else if (
          execution.result &&
          typeof execution.result === "object" &&
          execution.result !== null
        ) {
          this.extractedData.push(execution.result);
          console.log(`📦 Collected 1 item`);
        }

        // Update conversation
        this.conversation.push({ role: "assistant", content: aiResponse });

        // Wait a bit then get new page state
        await new Promise((resolve) => setTimeout(resolve, 2000));
        const newContext = await analyzePage(this.page);

        // Decide if task is complete
        if (this.isTaskComplete(aiResponse, newContext)) {
          console.log("🎉 Task appears complete!");
          break;
        }

        this.conversation.push({
          role: "user",
          content: `Action completed successfully. New page state: URL=${newContext.url}, Elements=${newContext.elements.length}. Continue with the task or extract data if ready.`,
        });
      } else {
        console.log(`❌ Failed: ${execution.error}`);
        this.conversation.push({
          role: "user",
          content: `Action failed with error: ${execution.error}. Try a different approach or selector.`,
        });
      }
    }

    await this.finish();
  }

  isTaskComplete(lastAction, pageContext) {
    const hasData = this.extractedData.length > 0;
    const actionLooksComplete =
      /extract|data|scrape|collect|done|complete|finish/i.test(lastAction);

    return hasData && actionLooksComplete;
  }

  async recordStep(action, pageContext, execution) {
    const step = {
      sessionId: this.sessionId,
      stepNumber: this.stepNumber,
      action,
      success: execution.success,
      result: execution.result,
      error: execution.error,
      timestamp: new Date(),
      url: pageContext.url,
      elementCount: pageContext.elements.length,
    };

    await this.db.steps.insertOne(step);

    // Save detailed context
    const contextFile = path.join(
      SESSION_DIR,
      `${this.sessionId}-step-${this.stepNumber}.json`
    );
    await fs.writeJson(contextFile, { step, pageContext }, { spaces: 2 });
  }

  async finish() {
    console.log(`\n🏁 Session Complete`);
    console.log(`📊 Total steps: ${this.stepNumber}`);
    console.log(`📦 Data extracted: ${this.extractedData.length} items`);

    if (this.extractedData.length > 0) {
      await this.saveData();
    }

    await this.db.sessions.updateOne(
      { sessionId: this.sessionId },
      {
        $set: {
          status: "completed",
          completedAt: new Date(),
          totalSteps: this.stepNumber,
          dataCount: this.extractedData.length,
        },
      },
      { upsert: true }
    );

    if (this.browser) await this.browser.close();
  }

  async saveData() {
    const timestamp = nowTS();

    // Always save JSON
    const jsonFile = path.join(
      OUTPUT_DIR,
      `${this.sessionId}-${timestamp}.json`
    );
    await fs.writeJson(
      jsonFile,
      {
        sessionId: this.sessionId,
        task: this.userTask,
        extractedAt: new Date(),
        data: this.extractedData,
      },
      { spaces: 2 }
    );

    console.log(`💾 JSON saved: ${jsonFile}`);

    // Save CSV if requested
    if (this.userTask.toLowerCase().includes("csv")) {
      const csvFile = path.join(
        OUTPUT_DIR,
        `${this.sessionId}-${timestamp}.csv`
      );
      const csv = this.convertToCSV(this.extractedData);
      await fs.writeFile(csvFile, csv, "utf8");
      console.log(`💾 CSV saved: ${csvFile}`);
    }
  }

  convertToCSV(data) {
    if (!data.length) return "";

    const allKeys = [...new Set(data.flatMap(Object.keys))];
    const headers = allKeys.join(",");
    const rows = data.map((item) =>
      allKeys
        .map((key) => `"${(item[key] || "").toString().replace(/"/g, '""')}"`)
        .join(",")
    );

    return [headers, ...rows].join("\n");
  }
}

// ---------------- CLI ----------------
(async () => {
  const args = process.argv.slice(2);
  let prompt = "";

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--prompt" && args[i + 1]) {
      prompt = args[i + 1];
      i++;
    } else if (arg.startsWith("--prompt=")) {
      prompt = arg.split("=")[1];
    } else if (arg.startsWith("--prompt")) {
      prompt = arg.replace(/^--prompt['"]?/, "").replace(/['"]$/, "");
    } else if (!arg.startsWith("--") && !prompt) {
      prompt = arg;
    }
  }

  if (!prompt) prompt = process.env.PROMPT;

  if (!prompt) {
    console.log("❌ No task provided!");
    console.log("\nUsage:");
    console.log("  node index.js --prompt 'any scraping task'");
    console.log("  node index.js 'any scraping task'");
    console.log("  PROMPT='task' node index.js");
    process.exit(1);
  }

  console.log(`🎯 Task: "${prompt}"`);

  const sessionId = sha256(prompt + Date.now()).slice(0, 12);
  const db = new DB(MONGO_URI, DB_NAME);

  try {
    await db.connect();
    const session = new DynamicSession(db, sessionId, prompt);
    await session.start();
    process.exit(0);
  } catch (e) {
    console.error("💥 Fatal error:", e.message);
    process.exit(1);
  } finally {
    await db.close();
  }
})();
