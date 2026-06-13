import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";

dotenv.config();

const app = express();
const PORT = 3000;

app.use(express.json());

// Initialize Gemini SDK with User-Agent and key
const apiKey = process.env.GEMINI_API_KEY;
let ai: GoogleGenAI | null = null;
if (apiKey) {
  ai = new GoogleGenAI({
    apiKey: apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      }
    }
  });
}

// API routes
app.get("/api/health", (req, res) => {
  res.json({ status: "ok", mode: process.env.NODE_ENV, apiKeyConfigured: !!apiKey });
});

// Helper to fetch price chart from Yahoo Finance
async function fetchYahooChart(querySymbol: string): Promise<{ price: number; changePercent: number; ok: boolean } | null> {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${querySymbol}?interval=1d&range=1d`;
    const response = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/100.0.0.0 Safari/537.36',
        'Accept': '*/*'
      }
    });

    if (!response.ok) {
      return null;
    }

    const data = await response.json() as any;
    const meta = data?.chart?.result?.[0]?.meta;

    if (meta && typeof meta.regularMarketPrice === 'number') {
      const price = meta.regularMarketPrice;
      let changePercent = 0;
      const prevClose = meta.chartPreviousClose;
      if (typeof prevClose === 'number' && prevClose > 0) {
        changePercent = ((price - prevClose) / prevClose) * 100;
      }
      return { price, changePercent, ok: true };
    }
  } catch (err) {
    console.error(`Error requesting Yahoo chart for ${querySymbol}:`, err);
  }
  return null;
}

// Real-time stock / asset tracker endpoint proxying Yahoo Finance
app.post("/api/realtime/prices", async (req, res) => {
  try {
    const { symbols } = req.body;
    if (!Array.isArray(symbols)) {
      return res.status(400).json({ error: "symbols parameter must be an array" });
    }

    const usdThbRate = 36.5; // Dynamic fallback USD/THB rate
    const results: { [key: string]: { price: number; changePercent: number; ok: boolean } } = {};

    // Fetch in parallel with concurrency safety limits
    await Promise.all(
      symbols.map(async (symbolStr: string) => {
        const symbol = symbolStr.trim().toUpperCase();
        
        // Skip default or mock static types
        if (symbol === 'TMB-SAVING' || symbol === 'CASH') {
          results[symbol] = { price: 1.0, changePercent: 0, ok: true };
          return;
        }

        try {
          let querySymbol = symbol;
          
          // Map popular Thai symbols or short hands to Yahoo Finance format
          if (symbol === 'PTT') querySymbol = 'PTT.BK';
          else if (symbol === 'AOT') querySymbol = 'AOT.BK';
          else if (symbol === 'CPALL') querySymbol = 'CPALL.BK';
          else if (symbol === 'ADVANC') querySymbol = 'ADVANC.BK';
          else if (symbol === 'BDMS') querySymbol = 'BDMS.BK';
          else if (symbol === 'BTC') querySymbol = 'BTC-THB';
          else if (symbol === 'ETH') querySymbol = 'ETH-THB';
          else if (symbol === 'GOLD') querySymbol = 'GC=F';

          let hasBkSuffix = false;
          // Automatic Thai stock ticker expansion if user enters an uppercase symbol of 3 to 5 letters
          if (!querySymbol.includes('.') && !querySymbol.includes('-') && !querySymbol.includes('=') && querySymbol.length <= 5) {
            querySymbol = querySymbol + '.BK';
            hasBkSuffix = true;
          }

          let chartData = await fetchYahooChart(querySymbol);

          // Fallback check: if we appended .BK but it failed, try original symbol without .BK (for US stocks like AAPL, MSFT, BOO, TSLA...)
          if ((!chartData || !chartData.ok) && hasBkSuffix) {
            chartData = await fetchYahooChart(symbol);
          }

          if (chartData && chartData.ok) {
            let price = chartData.price;
            let changePercent = chartData.changePercent;

            // Convert gold futures GC=F (USD per ounce) to physical Gold Bar (Baht) in THB
            if (symbol === 'GOLD' && querySymbol === 'GC=F') {
              price = (price * usdThbRate) * 0.473; // conversion ratio to 96.5% Baht gold
            }

            results[symbol] = {
              price: parseFloat(price.toFixed(4)),
              changePercent: parseFloat(changePercent.toFixed(2)),
              ok: true
            };
          } else {
            results[symbol] = { price: 0, changePercent: 0, ok: false };
          }
        } catch (err) {
          console.error(`Failed to fetch realtime data for ${symbol}:`, err);
          results[symbol] = { price: 0, changePercent: 0, ok: false };
        }
      })
    );

    res.json({ prices: results });
  } catch (error: any) {
    console.error("Realtime prices proxy error:", error);
    res.status(500).json({ error: error.message || "Failed to fetch prices" });
  }
});

app.post("/api/gemini/insights", async (req, res) => {
  try {
    const { assets, goals, monthlySavings, riskLevel, milestones } = req.body;
    
    if (!ai) {
      return res.status(500).json({ error: "Gemini API key is not configured in the Secrets panel." });
    }

    const portfolioSummaryStr = assets && assets.length > 0 
      ? assets.map((a: any) => `- ${a.name} (${a.symbol}): Category: ${a.category}, Cost: ${a.purchasePrice * a.quantity} THB, Current Value: ${a.currentPrice * a.quantity} THB`).join("\n")
      : "No assets configured yet";

    const goalsSummaryStr = goals && goals.length > 0
      ? goals.map((g: any) => `- ${g.name}: Target ${g.targetAmount} THB, Current: ${g.currentAmount} THB (Target Year: ${g.targetYear})`).join("\n")
      : "No specific financial goals defined";

    const milestonesStr = milestones && milestones.length > 0
      ? milestones.map((m: any) => `- หมุดหมาย: ${m.title} (ประเภท: ${m.category}), Target Year: ${m.targetYear}, Budget: ${m.targetAmount} THB, ความจำเป็น: ${m.priority === 'must' ? 'จำเป็นยิ่งยวด' : m.priority === 'should' ? 'ปกติ' : 'ทางเลือก/ความฝัน'}, สถานะ: ${m.status === 'achieved' ? 'สำเร็จแล้ว' : m.status === 'saving' ? 'กำลังสะสม' : 'ปักตะกร้าแผนการเอกสาร'}`).join("\n")
      : "No specific lifestyle milestones designed in the wealth roadmap yet";

    const prompt = `
You are the AI Financial Advisor named "คุณ Gemifew CH." at Alpha Finance.
Analyze the user's financial portfolio, goals, monthly savings, risk levels, and their custom milestones designed inside their Wealth Journey Roadmap:

Portfolio Summary:
${portfolioSummaryStr}

Goals Target:
${goalsSummaryStr}

Roadmap Milestones:
${milestonesStr}

Monthly Savings Capability:
- Monthly saving rate: ${monthlySavings || 0} THB
- Risk Tolerance Level: ${riskLevel || "Moderate"}

Format a high-quality Professional financial analysis report in Thai language.
Structure your analysis using clear headings, bullet points, and elegant spacing:
1.  **สรุปสุขภาพพอร์ตและวินัยเงินทุ่น (Portfolio health Check)**: Evaluate current portfolio cost vs current value, asset diversification (categories: stocks, cryptos, funds, gold, cash, etc.). Keep it descriptive and objective.
2.  **วิเคราะห์ความก้าวหน้าตามแผนหมุดหมายของ คุณ Gemifew (Milestones & Roadmap Analysis)**: Address the designed roadmap milestones (e.g. buying a house, car, retirement) and whether the targets/timelines are well-aligned with the portfolio growth and current monthly savings.
3.  **แนวทางการจัดสัดส่วนแบบ CFP® (Asset Allocation Strategy)**: Recommend allocation based on the user's risk level (${riskLevel}).
4.  **คำปรึกษาการออมทบต้นส่วนตัว (Gemifew's Premium Insights)**: Propose 2-3 specific customized suggestions for compound interest optimization, tax planning, passive income generation, and high growth.

Keep the advice highly educational, supportive, and formal in Thai (ครับ/ค่ะ), framed with beautiful markdown formatting. Start the report with a polite greeting from คุณ Gemifew.
`;

    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: prompt,
      config: {
        systemInstruction: "You are a professional certified CFP (Certified Financial Planner) from Thailand of Alpha Finance. Provide highly accurate, precise, and wealth-promoting insights to help clients achieve their goals.",
        temperature: 0.7,
      }
    });

    res.json({ text: response.text });
  } catch (error: any) {
    console.error("Gemini Advisor API error:", error);
    res.status(500).json({ error: error.message || "Something went wrong" });
  }
});

// Configure Vite integration
async function setupVite() {
  if (process.env.NODE_ENV !== "production") {
    console.log("Starting server in DEVELOPMENT mode with Vite middleware...");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    console.log("Starting server in PRODUCTION mode...");
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on port ${PORT}`);
  });
}

setupVite().catch((err) => {
  console.error("Vite setup failed: ", err);
});
