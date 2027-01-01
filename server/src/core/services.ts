import { createAi, publicAi, saveAi, testAi } from "./ai/index.js";
import { runApp } from "./apps/runner.js";
import { listConnections, patchSettings, readSettings, saveConnection } from "./apps/store.js";
import { audit, type AuditMeta } from "./audit.js";
import { cache } from "./cache.js";
import { getAll, database, getOne, insert, run, transaction } from "../lib/db/index.js";
import { EMAIL_METHODS, SENDER_FIELDS } from "./email/registry.js";
import { sendEmail } from "./email/send.js";
import { emailSendingProblems, loadPublicEmailConfig, saveEmailConfig } from "./email/store.js";
import { publish } from "./events.js";
import { createFolder, deleteMedia, getMedia, listFolders, uploadMedia } from "./media.js";
import { mediaInRecord, mediaUsage } from "./mediausage.js";
import { bulkCreate, bulkDelete, bulkUpdate, createRecord, deleteRecord, updateRecord } from "./mutations.js";
import { findOne, query } from "./query.js";
import { getModel } from "./registry.js";
import { applySecret, resolveSecret, secretState } from "./secret.js";
import { loadSecurity, setLogEnabled } from "./security.js";
import { HttpError, SYSTEM_CTX } from "./types.js";
import { AI_PROVIDERS } from "./ai/registry.js";

/**
 * What the engine already does for itself, given to extensions (endpoints and hooks) so a project does not
 * write it again. The records check the permissions of the context they are given; the rest checks nobody's:
 * the extension decides who may use it.
 */
export const services = {
  query,
  findOne,
  createRecord,
  updateRecord,
  deleteRecord,
  bulkCreate,
  bulkUpdate,
  bulkDelete,
  /** Your own SQL, on whichever database is in use. Each returns a promise. */
  db: { all: getAll, get: getOne, run, insert, transaction, get kind() { return database.kind; } },
  cache,
  publish,
  HttpError,
  SYSTEM_CTX,
  /** The email settings of Settings → Email, and sending with them. */
  email: {
    methods: EMAIL_METHODS,
    senderFields: SENDER_FIELDS,
    send: sendEmail,
    /** Why mail cannot be sent now, one line each; [] when it can. */
    problems: emailSendingProblems,
    /** Without the secrets: only whether each one is stored. */
    config: loadPublicEmailConfig,
    /** Changes what is given, leaves the rest. */
    save: saveEmailConfig,
  },
  /** The AI of Settings → AI: writing and translating, whichever provider is chosen there. */
  ai: { ...createAi("extension"), providers: AI_PROVIDERS, config: publicAi, save: saveAi, test: testAi },
  /** Installed apps: their settings, the models they are connected to, and running one now on a record. */
  apps: {
    run: runApp,
    connections: listConnections,
    saveConnection,
    /** Without the secrets; null when the app is not installed. */
    settings: readSettings,
    /** Changes the settings given and leaves the rest. */
    saveSettings: async (appId: string, values: Record<string, unknown>) => void (await patchSettings(appId, values)),
  },
  /** The activity log of Settings → Security. Writing never fails the caller. */
  activityLog: {
    /** The line says it comes from an extension: who did it is what you say, Stingray has not checked it. */
    write: (action: string, details?: Record<string, unknown>, meta?: Omit<AuditMeta, "source">) => audit(action, details, { ...meta, source: "extension" }),
    status: () => {
      const { enabled, driver } = loadSecurity().logs;
      return { enabled, driver };
    },
    setEnabled: setLogEnabled,
  },
  /** Encryption for API keys and tokens an extension keeps in the database. */
  secrets: { apply: applySecret, resolve: resolveSecret, state: secretState },
  /** The media library, on the storage chosen in Settings. */
  media: {
    upload: uploadMedia,
    get: getMedia,
    delete: deleteMedia,
    folders: listFolders,
    createFolder,
    /** The records that use a file, wherever it is: [] when it can be deleted. */
    usage: mediaUsage,
    /** The ids of the files a record uses. */
    inRecord: (model: string, record: Record<string, any> | null | undefined) => mediaInRecord(getModel(model), record),
  },
};
export type StingrayServices = typeof services;
