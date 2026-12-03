// File: src/app/api/analyze-raid/route.ts

export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { GoogleGenAI } from "@google/genai";
import { getFirebaseAdmin } from "@/lib/firebase-admin";
import { z } from "zod";

const analyzeRaidRequestSchema = z.object({
  force: z.boolean().optional(),
}).strict();


function retryableModelStatus(error: unknown): 429 | 503 | null {
  const readStatus = (value: unknown): 429 | 503 | null => {
    if (!value || typeof value !== "object") return null;
    const details = value as Record<string, unknown>;
    const nested = details.error && typeof details.error === "object"
      ? details.error as Record<string, unknown>
      : {};
    const statuses = [details.status, details.code, nested.status, nested.code];
    if (statuses.some((status) => status === 503 || status === "503" || status === "UNAVAILABLE")) return 503;
    if (statuses.some((status) => status === 429 || status === "429" || status === "RESOURCE_EXHAUSTED")) return 429;
    return null;
  };

  const status = readStatus(error);
  if (status) return status;
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    try {
      return readStatus(JSON.parse(error.message));
    } catch {
      return null;
    }
  }
  return null;
}

export async function POST(request: Request) {
  const authorization = request.headers.get("authorization");
  const token = authorization?.startsWith("Bearer ")
    ? authorization.slice(7).trim()
    : "";

  if (!token) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let admin;
  try {
    admin = getFirebaseAdmin();
    await admin.auth.verifyIdToken(token);
  } catch {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    let requestPayload: unknown = {};
    try {
      const requestText = await request.text();
      requestPayload = requestText ? JSON.parse(requestText) : {};
    } catch {
      return NextResponse.json({
        error: "Bad Request",
        details: { formErrors: ["Request body must contain valid JSON."], fieldErrors: {} },
      }, { status: 400 });
    }

    const validation = analyzeRaidRequestSchema.safeParse(requestPayload);
    if (!validation.success) {
      return NextResponse.json({
        error: "Bad Request",
        details: validation.error.flatten(),
      }, { status: 400 });
    }
    
    // 🔐 Clean private key of any hidden enclosing string formatting from environments

    const geminiApiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;

    if (!geminiApiKey) {
      return NextResponse.json({
        error: "Missing critical Gemini API Key."
      }, { status: 400 });
    }

    const adminDb = admin.db;
    const ai = new GoogleGenAI({
      apiKey: geminiApiKey,
      // Retry only the model request, never the database write or entire sync.
      httpOptions: {
        retryOptions: {
          attempts: 3,
          initialDelay: 1,
          maxDelay: 2,
          expBase: 2,
          jitter: 0.25,
          httpStatusCodes: [429, 503],
        },
      },
    });

    const configSnap = await adminDb.collection("admin_settings").doc("risk_profile").get();
    const systemInstructionOverride = configSnap.exists 
      ? configSnap.data()?.riskPrompt 
      : "You are an expert infrastructure construction systems risk evaluator.";

    // Fetch up to 25 items from each source concurrently
    const [journalSnapshot, fieldSnapshot] = await Promise.all([
      adminDb.collectionGroup("entries").limit(25).get(),
      adminDb.collectionGroup("sub_observations")
        .where("observationType", "==", "Risk")
        .limit(25).get()
    ]);

    const itemsToProcess: string[] = [];

    // Source A: Extract from Project Journal logs (/project_journals/{projectId}/entries/{docId})
    journalSnapshot.forEach((doc) => {
      const data = doc.data();
      const pathSegments = doc.ref.path.split("/");
      const inferredProjectId = pathSegments[1] || "Global Context";

      if (data.text) {
        itemsToProcess.push(`[ID: ${doc.id}][Project: ${inferredProjectId}][Source: Project Journal] Text: ${data.text}`);
      }
    });

    // Aggregate unique parent observation document IDs to avoid N+1 queries
    const parentObservationIds = new Set<string>();
    fieldSnapshot.forEach((doc) => {
      const pathSegments = doc.ref.path.split("/");
      const parentObservationId = pathSegments[1];
      if (parentObservationId) {
        parentObservationIds.add(parentObservationId);
      }
    });

    const parentIdList = Array.from(parentObservationIds);
    const parentSnaps = await Promise.all(
      parentIdList.map(async (parentObsId) => {
        const snap = await adminDb.collection("field_observations").doc(parentObsId).get();
        return { id: parentObsId, exists: snap.exists, data: snap.data() };
      })
    );

    const parentProjectMap: Record<string, string> = {};
    parentSnaps.forEach((p) => {
      if (p.exists && p.data?.projectId) {
        parentProjectMap[p.id] = p.data.projectId;
      } else {
        parentProjectMap[p.id] = "Global";
      }
    });

    // Source B: Extract from nested field observation sub-collections (/field_observations/{obsId}/sub_observations/{subId})
    fieldSnapshot.forEach((doc) => {
      const data = doc.data();
      const pathSegments = doc.ref.path.split("/");
      const parentObservationId = pathSegments[1] || "Global";
      const inferredProjectId = parentProjectMap[parentObservationId] || "Global";

      if (data.description) {
        itemsToProcess.push(`[ID: ${doc.id}][Project: ${inferredProjectId}][ParentObs: ${parentObservationId}][Source: Field Observation] Description: ${data.description}`);
      }
    });

    if (itemsToProcess.length === 0) {
      return NextResponse.json({ message: "No active text logs or risk updates found to evaluate." });
    }

    const textToAnalyze = itemsToProcess.join("\n\n");

    let response: Awaited<ReturnType<typeof ai.models.generateContent>>;
    try {
      response = await ai.models.generateContent({
        model: process.env.RAID_ANALYSIS_MODEL?.trim() || "gemini-3.5-flash-lite",
        contents: `Analyze these construction updates and map them out into structured matrix items. Extrapolate reasonable probability integers (1-4) and importance categories based on context:\n\n${textToAnalyze}`,
        config: {
          systemInstruction: systemInstructionOverride,
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: {
              items: {
                type: "ARRAY",
                items: {
                  type: "OBJECT",
                  properties: {
                    sourceReferenceId: { type: "STRING" },
                    projectId: { type: "STRING" },
                    sourceType: { type: "STRING", enum: ["Project Journal", "Field Observation"] },
                    title: { type: "STRING" },
                    description: { type: "STRING" },
                    classification: { type: "STRING", enum: ["Risk", "Assumption", "Issue", "Dependency"] },
                    importance: { type: "STRING", enum: ["Critical", "Mandatory", "High", "Medium", "Low"] },
                    probability: { type: "INTEGER", description: "Likelihood weight score rating from 1 to 4" }
                  },
                  required: ["sourceReferenceId", "projectId", "sourceType", "title", "description", "classification", "importance", "probability"],
                },
              },
            },
          },
        },
      });
    } catch (error: unknown) {
      const status = retryableModelStatus(error);
      if (status) {
        console.warn("RAID model temporarily unavailable", { status });
        return NextResponse.json({
          error: "AI risk analysis is temporarily unavailable. Please try again shortly.",
          code: status === 503 ? "MODEL_UNAVAILABLE" : "MODEL_RATE_LIMITED",
          retryable: true,
        }, { status, headers: { "Retry-After": "10" } });
      }
      throw error;
    }

    let jsonText = response.text || "{\"items\":[]}";
    
    // 🛡️ GLITCH-PROOF STRING CLEANING: Strips Markdown blocks safely using standard string slicing instead of regular expressions
    jsonText = jsonText.trim();
    if (jsonText.startsWith("```")) {
      const firstLineBreak = jsonText.indexOf("\n");
      if (firstLineBreak !== -1) {
        jsonText = jsonText.substring(firstLineBreak + 1);
      } else {
        jsonText = jsonText.substring(3);
      }
    }
    if (jsonText.endsWith("```")) {
      jsonText = jsonText.substring(0, jsonText.length - 3);
    }
    jsonText = jsonText.trim();

    const { items } = JSON.parse(jsonText);

    const batch = adminDb.batch();
    
    for (const item of items) {
      const raidRef = adminDb.collection("raid_matrix").doc();
      const assignedOwner = item.classification === "Dependency" || item.classification === "Issue" 
        ? "IT Consultant" 
        : "ORAT Team";

      const rawProb = parseInt(item.probability);
      const parsedProbability = isNaN(rawProb) ? 2 : Math.max(1, Math.min(4, rawProb));
      const importanceVal = item.importance || "Medium";

      const title = item.title || "";
      const description = item.description || "";
      const classification = item.classification || "Risk";
      const roamCategory = classification;
      const projectId = item.projectId || "Global";
      const status = "Identified";

      const textPool = [title, description, classification, roamCategory, status, projectId].join(" ").toLowerCase();
      const search_tags = Array.from(new Set(textPool.split(/[\s,.;:!?()"/#&\-_]+/).filter(w => w.length > 1)));

      batch.set(raidRef, {
        sourceReferenceId: item.sourceReferenceId || "",
        projectId,
        sourceType: item.sourceType || "Field Observation",
        title,
        description,
        classification,
        roamCategory,
        importance: importanceVal,
        impactLevel: importanceVal, // populate both keys for cross-layout support
        probability: parsedProbability,
        status,
        assignedOwner,
        isItOwned: assignedOwner === "IT Consultant",
        dispositionNotes: "",
        historicalComments: [],
        sourceContextLink: item.sourceType === "Project Journal" 
          ? "PM Daily Log / Workbench Tracker" 
          : "Field Site Inspection Update", 
        analyzedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        search_tags
      });
    }
    
    await batch.commit();

    return NextResponse.json({ 
      success: true, 
      processedCount: items ? items.length : 0 
    });

  } catch (error: any) {
    console.error("RAID Pipeline Error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
