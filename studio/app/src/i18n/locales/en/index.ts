import common from "./common.json";
import shell from "./shell.json";
import settings from "./settings.json";
import auth from "./auth.json";
import dashboard from "./dashboard.json";
import activity from "./activity.json";
import projects from "./projects.json";
import plugins from "./plugins.json";
import observability from "./observability.json";
import workflow from "./workflow.json";
import admin from "./admin.json";
import errors from "./errors.json";

const messages = {
  ...common,
  ...shell,
  settings,
  auth,
  dashboard,
  activity,
  projects,
  plugins,
  observability,
  workflow,
  admin,
  errors,
};

export default messages;
