import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { Env, Props } from "./env";
import { allowedLogin } from "./env";
import { garminGet, GarminError, type Query } from "./garmin";
import { chunkRange, daySpan, MAX_CHUNK_DAYS, MAX_RANGE_DAYS, mergeChunks } from "./ranges";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const range = {
  startDate: date.describe(`First day, inclusive (YYYY-MM-DD). Ranges up to ${MAX_RANGE_DAYS} days are fine.`),
  endDate: date.describe("Last day, inclusive (YYYY-MM-DD)"),
};
const day = { date: date.describe("Calendar day (YYYY-MM-DD)") };

const MAX_CHARS = 200_000;

// Fields Garmin returns that Claude doesn't need and that identify you or where you live:
// owner name/ID/photo URLs on activities, and GPS start/end points (often your front door).
const DROP_KEY = /^(owner|userProfilePk$|userProfilePK$|userId$)|(Latitude|Longitude)$|^(polyline|geoPolylineDTO)$/i;

export function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (!DROP_KEY.test(k)) out[k] = scrub(v);
    return out;
  }
  return value;
}

function result(data: unknown) {
  let text = JSON.stringify(scrub(data), null, 1) ?? "null";
  if (text.length > MAX_CHARS) text = text.slice(0, MAX_CHARS) + "\n…[truncated: ask for a shorter range]";
  return { content: [{ type: "text" as const, text }] };
}

function failure(err: unknown) {
  const message = err instanceof GarminError ? err.message : `Unexpected error: ${(err as Error)?.message ?? err}`;
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

// ---------- Team calendar: published iCal/webcal links ----------
// Only these calendar services can be fetched, so the tool can't be pointed at anything else.
const CAL_HOSTS = /(^|\.)(icloud\.com|calendar\.google\.com|outlook\.live\.com|outlook\.office365\.com|outlook\.office\.com)$/i;
const CAL_MAX_CHARS = 8_000_000;
// Fields kept per event: enough for dates, titles, repeats and cancellations. Descriptions,
// locations, attendees and alarms are dropped to keep answers small.
const CAL_KEEP = /^(UID|SUMMARY|DTSTART|DTEND|DURATION|RRULE|EXDATE|RECURRENCE-ID|STATUS)$/;

function calendarUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim().replace(/^webcals?:\/\//i, "https://"));
  } catch {
    throw new GarminError(400, "That is not a valid calendar link.");
  }
  url.protocol = "https:";
  if (!CAL_HOSTS.test(url.hostname)) {
    throw new GarminError(400, "Only iCloud, Google Calendar and Outlook calendar links are allowed.");
  }
  return url;
}

async function fetchCalendar(raw: string): Promise<string> {
  let url = calendarUrl(raw);
  for (let hop = 0; hop < 4; hop++) {
    const res = await fetch(url.toString(), { redirect: "manual", headers: { accept: "text/calendar, */*" } });
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get("location");
      if (!next) break;
      url = calendarUrl(new URL(next, url).toString());
      continue;
    }
    if (!res.ok) throw new GarminError(res.status, `The calendar server answered ${res.status}. Is the link still shared?`);
    const text = await res.text();
    if (text.length > CAL_MAX_CHARS) throw new GarminError(413, "This calendar is too large.");
    if (!text.includes("BEGIN:VCALENDAR")) throw new GarminError(422, "That link did not return a calendar.");
    return text;
  }
  throw new GarminError(508, "The calendar link redirected too often.");
}

function calendarDay(value: string): string {
  const m = value.match(/(\d{4})(\d{2})(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : "";
}

/** Keeps events starting in [from, to] (and repeating events that start before), with a few fields each. */
export function slimCalendar(ics: string, from: string, to: string) {
  const lines = ics.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  const out = ["BEGIN:VCALENDAR"];
  let event: string[] | null = null;
  let depth = 0;
  let total = 0;
  let kept = 0;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") {
      event = [];
      depth = 0;
      continue;
    }
    if (line === "END:VEVENT") {
      if (event) {
        total++;
        const startLine = event.find((l) => /^DTSTART[;:]/.test(l)) ?? "";
        const start = calendarDay(startLine.slice(startLine.lastIndexOf(":") + 1));
        const repeats = event.some((l) => l.startsWith("RRULE"));
        if (start && start <= to && (start >= from || repeats)) {
          out.push("BEGIN:VEVENT", ...event, "END:VEVENT");
          kept++;
        }
      }
      event = null;
      continue;
    }
    if (!event) continue;
    if (line.startsWith("BEGIN:")) depth++;
    else if (line.startsWith("END:")) depth--;
    else if (depth === 0 && CAL_KEEP.test(line.split(/[;:]/)[0].toUpperCase())) event.push(line.slice(0, 300));
  }
  out.push("END:VCALENDAR");
  return { startDate: from, endDate: to, events: kept, eventsInCalendar: total, ics: out.join("\n") };
}

type Shape = Record<string, z.ZodType>;

function buildServer(env: Env): McpServer {
  const server = new McpServer({ name: "garmin-mcp", version: "0.1.0" });

  const tool = <S extends Shape>(
    name: string,
    description: string,
    inputSchema: S,
    call: (args: z.infer<z.ZodObject<S>>) => [string, Query?],
  ) => {
    server.registerTool(
      name,
      { description, inputSchema, annotations: { readOnlyHint: true, openWorldHint: true } },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (async (args: any) => {
        try {
          if (inputSchema !== (range as unknown)) {
            const [path, query] = call(args);
            return result(await garminGet(env, path, query));
          }
          // Date-range tool: Garmin allows at most 28 days per request, so split longer ranges.
          const span = daySpan(args.startDate, args.endDate);
          if (!(span >= 1)) throw new GarminError(400, "endDate must be on or after startDate.");
          if (span > MAX_RANGE_DAYS) throw new GarminError(400, `Ask for at most ${MAX_RANGE_DAYS} days at a time.`);
          const parts: unknown[] = [];
          for (const [startDate, endDate] of chunkRange(args.startDate, args.endDate, MAX_CHUNK_DAYS)) {
            const [path, query] = call({ ...args, startDate, endDate });
            parts.push(await garminGet(env, path, query));
          }
          return result(mergeChunks(parts));
        } catch (err) {
          return failure(err);
        }
      }) as never,
    );
  };

  tool("get_daily_summaries", "Daily summary per day: steps, calories, distance, intensity minutes, resting heart rate, stress, Body Battery.", range,
    (a) => ["/usersummary-service/v2/dailysummaries", { startDate: a.startDate, endDate: a.endDate }]);

  tool("get_daily_steps", "Total steps and step goal per day.", range,
    (a) => [`/usersummary-service/stats/steps/daily/${a.startDate}/${a.endDate}`]);

  tool("get_daily_stress", "Average and max stress per day.", range,
    (a) => [`/usersummary-service/stats/stress/daily/${a.startDate}/${a.endDate}`]);

  tool("get_sleep_summaries", "Sleep summary per night (matched to the day you woke up): duration, stages, score.", range,
    (a) => ["/sleep-service/sleep/dailySleepSummariesByDate", { startDate: a.startDate, endDate: a.endDate }]);

  tool("get_sleep_detail", "Detailed sleep for one night, including stage timeline, HR, SpO2 and respiration when available.", day,
    (a) => ["/sleep-service/sleep/dailySleep", { date: a.date }]);

  tool("get_daily_heart_rate", "Heart rate through one day, plus resting, min and max HR. Large: ask for one day at a time.", day,
    (a) => ["/wellness-service/wellness/dailyHeartRate", { date: a.date }]);

  tool("get_hrv_summaries", "Overnight heart rate variability (HRV) summary per day, with baseline and status.", range,
    (a) => [`/hrv-service/hrv/daily/${a.startDate}/${a.endDate}`]);

  tool("get_body_battery", "Body Battery per day: charged, drained, highest and lowest.", range,
    (a) => ["/wellness-service/wellness/bodyBattery/reports/daily", { startDate: a.startDate, endDate: a.endDate }]);

  tool("get_spo2", "Blood oxygen (SpO2) for one day.", day,
    (a) => [`/wellness-service/wellness/daily/spo2acclimation/${a.date}`]);

  tool("get_weight", "Weight and body-composition measurements in a date range.", range,
    (a) => [`/weight-service/weight/range/${a.startDate}/${a.endDate}`]);

  tool("get_vo2_max", "VO2 Max estimates per day.", range,
    (a) => [`/metrics-service/metrics/maxmet/daily/${a.startDate}/${a.endDate}`]);

  tool("get_fitness_age", "Fitness age on a given day.", day,
    (a) => [`/fitnessage-service/fitnessage/v2/${a.date}`]);

  tool("get_hydration", "Hydration log per day.", range,
    (a) => [`/usersummary-service/stats/hydration/daily/${a.startDate}/${a.endDate}`]);

  tool(
    "search_activities",
    "List recorded activities (walks, strength training, swims…) newest first, optionally filtered by date and parent activity type.",
    {
      startDate: date.optional().describe("First day, inclusive (YYYY-MM-DD)"),
      endDate: date.optional().describe("Last day, inclusive (YYYY-MM-DD)"),
      activityType: z.string().optional().describe("Parent activity type key, e.g. walking, fitness_equipment. See list_activity_types."),
      start: z.number().int().min(0).default(0).describe("Offset for paging"),
      limit: z.number().int().min(1).max(100).default(20),
    },
    (a) => ["/activitylist-service/activities/search/activities", { startDate: a.startDate, endDate: a.endDate, activityType: a.activityType, start: a.start, limit: a.limit }],
  );

  tool("get_activity", "Full details for one activity by ID (from search_activities).", { activityId: z.union([z.number().int(), z.string().regex(/^\d+$/)]) },
    (a) => [`/activity-service/activity/${a.activityId}`]);

  tool("get_activity_workouts", "Sets and reps logged for a strength workout activity.", { activityId: z.union([z.number().int(), z.string().regex(/^\d+$/)]) },
    (a) => [`/activity-service/activity/${a.activityId}/workouts`]);

  tool("list_activity_types", "Activity type keys and their parents, for filtering search_activities.", {},
    () => ["/activity-service/activity/activityTypes/simple"]);

  tool("get_heart_rate_zones", "Your heart rate zones as configured in Garmin Connect.", {},
    () => ["/biometric-service/heartRateZones/v2"]);

  tool("get_profile_settings", "Profile settings: units, time zone, height, weight, etc.", {},
    () => ["/userprofile-service/userprofile/settings"]);

  server.registerTool(
    "get_calendar",
    {
      description:
        "Events from a published calendar link (iCloud, Google Calendar or Outlook; webcal:// or https://), as a slim iCal text with title, times, repeats and status. Up to 400 days at a time.",
      inputSchema: {
        url: z.string().min(8).max(2000).describe("The calendar's published link, webcal:// or https://"),
        ...range,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (async (args: any) => {
      try {
        const span = daySpan(args.startDate, args.endDate);
        if (!(span >= 1) || span > 400) throw new GarminError(400, "Ask for 1 to 400 days at a time.");
        return result(slimCalendar(await fetchCalendar(args.url), args.startDate, args.endDate));
      } catch (err) {
        return failure(err);
      }
    }) as never,
  );

  return server;
}

/** Stateless MCP over Streamable HTTP. Reached only after the OAuth provider has validated the token. */
export const mcpHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext & { props?: Props }): Promise<Response> {
    if (!ctx.props?.login || ctx.props.login.toLowerCase() !== allowedLogin(env)) {
      return new Response("Forbidden", { status: 403 });
    }
    const server = buildServer(env);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};
