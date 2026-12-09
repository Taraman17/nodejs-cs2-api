/**
 * @requires child_process
 * @requires node-pty
 * @requires express
 * @requires express.Router
 * @requires ./logger.js
 * @requires ./config.js
 * @requires ./serverInfo.js
 * @requires ./controlEmitter.js
 * @requires ./sharedFunctions.js
 * @requires ./dockerUp.js
 * @requires ./updateProgress.js
 * @requires ./gameModes.js
 */

const { exec } = require("child_process");
const pty = require("node-pty");
const express = require("express");
var router = express.Router();
const logger = require("./logger.js");
var cfg = require("./configClass.js");
var serverInfo = require("./serverInfo.js");
var controlEmitter = require("./controlEmitter.js");
const sf = require("./sharedFunctions.js");
const dockerUp = require("./dockerUp.js");
const reportUpdateProgress = require("./updateProgress.js");
const { resolveGameMode } = require("./gameModes.js");

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function waitForAuthResult(res, onSuccess, onFailure) {
  let settled = false;
  let timeout;

  const cleanup = () => {
    clearTimeout(timeout);
    controlEmitter.removeListener("exec", handleAuthResult);
    res.removeListener("close", cleanup);
  };

  const finish = (callback) => {
    if (settled || res.headersSent) {
      return;
    }
    settled = true;
    cleanup();
    callback();
  };

  const handleAuthResult = (operation, action) => {
    if (operation !== "auth") {
      return;
    }
    if (action === "end") {
      finish(onSuccess);
    } else if (action === "fail") {
      finish(onFailure);
    }
  };

  controlEmitter.on("exec", handleAuthResult);
  res.once("close", cleanup);
  timeout = setTimeout(() => finish(onFailure), 60000);
}

function buildMapchangeCommand(map, reload) {
  // On reload, the map is already running, so we don't need to check the map list.
  if (map.official || reload) return `map ${map.name}`;
  if (map.workshopID != "") return `host_workshop_map ${map.workshopID}`;
  return `ds_workshop_changelevel ${map.name}`;
}

function changeMap(mapArg, reload = false) {
  if (serverInfo.serverState.operationPending != "none") {
    logger.warn(
      `Mapchange triggered, while ${serverInfo.serverState.operationPending} pending.`,
    );
    return Promise.reject(
      new ApiError(
        503,
        `Another Operation is Pending: ${serverInfo.serverState.operationPending}`,
      ),
    );
  }

  // On reload, for workshop maps, we use a minimal map object for
  // compatibility with the rest of the function.
  const map = reload
    ? (sf.getMap(mapArg) ?? { name: mapArg, official: false })
    : sf.getMap(mapArg);

  if (map == undefined) {
    return Promise.reject(new ApiError(501, `Map ${mapArg} not available`));
  }

  controlEmitter.emit("exec", "mapchange", "start");

  return sf
    .executeRcon(buildMapchangeCommand(map, reload))
    .then((answer) => {
      if (
        // This answer is only received for official maps, not for workshop maps.
        map.official &&
        answer.indexOf(
          `CHostStateMgr::QueueNewRequest( Changelevel (${map.name})`,
        ) == -1
      ) {
        throw new ApiError(501, `Mapchange failed: ${answer}`);
      }

      const completion = new Promise((resolve, reject) => {
        const onExec = (operation, action) => {
          if (operation == "mapchange" && action == "end") {
            cleanup();
            resolve();
          }
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new ApiError(501, "Mapchange failed - timeout"));
        }, 30000);
        const cleanup = () => {
          clearTimeout(timer);
          controlEmitter.removeListener("exec", onExec);
        };
        controlEmitter.on("exec", onExec);
      });

      if (cfg.webSockets) {
        // Answer immediately, the result will be sent via WebSocket.
        completion.catch(() =>
          controlEmitter.emit("exec", "mapchange", "fail"),
        );
        return;
      }
      return completion;
    })
    .catch((err) => {
      controlEmitter.emit("exec", "mapchange", "fail");
      throw err instanceof ApiError
        ? err
        : new ApiError(501, `RCON error: ${err.toString()}`);
    });
}

//--------------------------- V1.0 ----------------------------//
/**
 * @apiDescription Manually Authenticate RCON
 *
 * @api {get} /authenticate
 * @apiVersion 1.0
 * @apiName Authenticate
 * @apiGroup RCON
 *
 * @ApiSuccess {boolean} authneticated
 * @apiSuccessExample {json}
 *     HTTP/1.1 200 OK
 *     { "authenticated": true/false }
 */
router.get("/authenticate", (req, res) => {
  sf.authenticate()
    .then((data) => {
      res.json(data);
    })
    .catch((data) => {
      res.json(data);
    });
});

/**
 * @apiDescription serverData request
 *
 * @api {get} /info/serverInfo
 * @apiVersion 1.0
 * @apiName serverInfo
 * @apiGroup Info
 *
 * @apiSuccess {json} serverInfo object (see './serverInfo.js' for example)
 * @apiError {string} error
 * @apiErrorExample {json}
 *     HTTP/1.1 503 Service Unavailable
 *     { "error": "RCON not authenticated" }
 */
router.get("/info/serverInfo", (req, res) => {
  logger.verbose("Processing Serverinfo request.");
  if (serverInfo.serverState.authenticated) {
    res.json(serverInfo.getAll());
  } else if (!serverInfo.serverState.serverRunning) {
    res.status(503).json({ error: "CS:GO Server not running." });
  } else if (!serverInfo.serverState.authenticated) {
    res.status(503).json({ error: "RCON not authenticated." });
  }
});

/**
 * @apiDescription Query if CS:GO server is running.
 *
 * @api {get} /info/runstatus
 * @apiVersion 1.0
 * @apiName RunStatus
 * @apiGroup Info
 *
 * @apiSuccess {boolean} running
 * @apiSuccessExample {json}
 *     HTTP/1.1 200 OK
 *     { "running": true/false}
 */
router.get("/info/runstatus", (req, res) => {
  if (
    serverInfo.serverState.operationPending == "start" ||
    serverInfo.serverState.operationPending == "stop"
  ) {
    waitForAuthResult(
      res,
      () => res.json({ running: serverInfo.serverState.serverRunning }),
      () =>
        res.status(503).json({ error: "Could not determine server status." }),
    );
  } else {
    res.json({ running: serverInfo.serverState.serverRunning });
  }
});

/**
 * @apiDescription Query if RCON is authenticated
 *
 * @api {get} /info/rconauthstatus
 * @apiVersion 1.0
 * @apiName RconAuthStatus
 * @apiGroup Info
 *
 * @apiSuccess {boolean} rconauth
 * @apiSuccessExample {json}
 *     HTTP/1.1 200 OK
 *     { "rconauth": true/false}
 */
router.get("/info/rconauthstatus", (req, res) => {
  if (serverInfo.serverState.operationPending == "auth") {
    waitForAuthResult(
      res,
      () => res.json({ rconauth: serverInfo.serverState.authenticated }),
      () => res.status(503).json({ error: "RCON authentication failed." }),
    );
  } else {
    res.json({ rconauth: serverInfo.serverState.authenticated });
  }
});

/**
 * @apiDescription Get filter info.
 *
 * @api {get} /filter
 * @apiVersion 1.0
 * @apiName Filter Info
 * @apiGroup filter
 *
 * @apiSuccess {json} Filters
 * @apiSuccessExample {json}
 *     HTTP/1.1 200 OK
 *     { "type": {string}, "filters": {array of strings} }
 */
router.get("/filter", (req, res) => {
  res.json({ type: serverInfo.mapFilterType, filters: serverInfo.mapFilters });
});

/**
 * @apiDescription Reset filter to empty.
 *
 * @api {get} /filter/reset
 * @apiVersion 1.0
 * @apiName Reset Filters
 * @apiGroup filter
 *
 * @apiSuccess {json} filters
 * @apiSuccessExample {json}
 *     HTTP/1.1 200 OK
 *     { "type": {string}, "filters": {array of strings} }
 */
router.get("/filter/reset", (req, res) => {
  serverInfo.mapFilterReset();
  res.json({ type: serverInfo.mapFilterType, filters: serverInfo.mapFilters });
});

/**
 * @apiDescription Add a Filter
 *
 * @api {post} /filter/add
 * @apiVersion 1.0
 * @apiName Add filter
 * @apiGroup filter
 *
 * @apiParam {string} filter Filter text
 * @apiParamExample {string} filter
 *     'dz_'
 *
 * @apiSuccess {json} Filters
 * @apiSuccessExample {json}
 *     HTTP/1.1 200 OK
 *     { "type": {string}, "filters": {array of strings} }
 * @apiError {string} error
 * @apiErrorExample {json}
 *     HTTP/1.1 400 Bad Request
 *     { "error": "Submitted filter text not safe." }
 */
router.post("/filter/add", (req, res) => {
  if (!req.query.filter) {
    return res
      .status(400)
      .json({ error: "Required parameter 'filter' is missing" });
  }

  const safe = /^[a-zA-Z0-9-_]*$/;
  if (!safe.test(req.query.filter)) {
    return res.status(400).json({ error: "Submitted filter text not safe." });
  } else {
    serverInfo.mapFilters.push(req.query.filter);
  }
  res.json({ type: serverInfo.mapFilterType, filters: serverInfo.mapFilters });
});

/**
 * @apiDescription Remove a Filter
 *
 * @api {post} /filter/remove
 * @apiVersion 1.0
 * @apiName Remove filter
 * @apiGroup filter
 *
 * @apiParam {string} filter Filter text
 * @apiParamExample {string} filter
 *     'dz_'
 *
 * @apiSuccess {json} Filters
 * @apiSuccessExample {json}
 *     HTTP/1.1 200 OK
 *     { "type": {string}, "filters": {array of strings} }
 * @apiError {string} error
 * @apiErrorExample {json}
 *     HTTP/1.1 400 Bad Request
 *     { "error": "No filter was removed." }
 */
router.post("/filter/remove", (req, res) => {
  if (!req.query.filter) {
    return res
      .status(400)
      .json({ error: "Required parameter 'filter' is missing" });
  }

  let oldLength = serverInfo.mapFilters.length;
  serverInfo.mapFilterRemove(req.query.filter);
  if (oldLength == serverInfo.mapFilters.length) {
    return res.status(400).json({ error: "No filter was removed." });
  }
  res.json({ type: serverInfo.mapFilterType, filters: serverInfo.mapFilters });
});

/**
 * @apiDescription Set filter type.
 *
 * @api {post} /filter/type
 * @apiVersion 1.0
 * @apiName Set filter type
 * @apiGroup filter
 *
 * @apiParam {string} type Filter type ('include' / 'exclude')
 * @apiParamExample {string} type
 *     "include"
 *
 * @apiSuccess {json} Filters
 * @apiSuccessExample {json}
 *     HTTP/1.1 200 OK
 *     { "type": {string}, "filters": {array of strings} }
 * @apiError {string} error
 * @apiErrorExample {json}
 *     HTTP/1.1 400 Bad Request
 *     { "error": "Invalid type string." }
 */
router.post("/filter/type", (req, res) => {
  if (!req.query.type) {
    return res
      .status(400)
      .json({ error: "Required parameter 'type' is missing" });
  }

  if (req.query.type === "include" || req.query.type === "exclude") {
    serverInfo.mapFilterType = req.query.type;
  } else {
    return res.status(400).json({ error: "Invalid type string." });
  }
  res.json({ type: serverInfo.mapFilterType, filters: serverInfo.mapFilters });
});

/**
 * @apiDescription Start CS:GO Server
 *
 * @api {get} /control/start
 * @apiVersion 1.0
 * @apiName Start
 * @apiGroup Control
 *
 * @apiParam {string} mapname filename of the map without extension (.bsp)
 * @apiParamExample {string} Map-example
 *     cs_italy
 *
 * @apiSuccess {boolean} success
 * @apiSuccessExample {json}
 *     HTTP/1.1 200 OK
 *     { "success": true }
 * @apiError {string} error
 * @apiErrorExample {json}
 *     HTTP/1.1 503 Service Unavailable
 *     { "error": "Server already running" }
 */
router.get("/control/start", (req, res) => {
  var args = req.query;

  if (
    !serverInfo.serverState.serverRunning &&
    serverInfo.serverState.operationPending == "none"
  ) {
    let action = cfg.type == "docker" ? "update" : "start";
    controlEmitter.emit("exec", action, "start");
    logger.verbose("Starting server.");
    let startMap = "de_dust2";
    const safe = /^[a-zA-Z0-9-_]*$/;
    if (!safe.test(args.startmap)) {
      logger.warn(
        `Supplied mapname ${args.startmap} is not safe, using de_dust2`,
      );
    } else {
      startMap = args.startmap;
    }
    let commandLine = "";
    if (cfg.type == "local") {
      commandLine = `${cfg.serverCommandline} +map ${startMap}`;
    } else if (cfg.type == "docker") {
      commandLine = `${cfg.serverCommandline}`;
    } else {
      logger.error(`Unknown server type in config: ${cfg.type}`);
      res
        .status(501)
        .json({ error: `Unknown server type in config: ${cfg.type}` });
      return;
    }
    logger.info(commandLine);
    exec(commandLine, async (error, stdout, stderr) => {
      if (error) {
        // node couldn't execute the command.
        res.status(501).json({ error: error.code });
        logger.error("Error Code: " + error.code);
        logger.error("Signal received: " + error.signal);
        logger.error(stderr);
        serverInfo.serverState.serverRunning = false;
        controlEmitter.emit("exec", "start", "fail");
      } else {
        logger.verbose("Server started");
        if (cfg.type == "docker") {
          try {
            await dockerUp.dockerUpdate();
          } catch (dockerError) {
            logger.error(
              `Docker log stream could not be started: ${dockerError}`,
            );
            serverInfo.serverState.serverRunning = false;
            controlEmitter.emit("exec", "start", "fail");
            if (!res.headersSent) {
              res.status(501).json({ error: "Docker startup failed." });
            }
            return;
          }
        }
        controlEmitter.on("exec", function startCallback(operation, action) {
          if (
            operation == "auth" &&
            action == "end" &&
            serverInfo.serverState.authenticated == true
          ) {
            res.json({ success: true });
            controlEmitter.removeListener("exec", startCallback);
          } else if (
            operation == "auth" &&
            action == "end" &&
            serverInfo.serverState.authenticated == false
          ) {
            res.status(501).json({ error: "RCON Authentication failed." });
            controlEmitter.emit("exec", "start", "fail");
            controlEmitter.removeListener("exec", startCallback);
          }
        });
        serverInfo.serverState.serverRunning = true;
      }
    });
  } else if (serverInfo.serverState.serverRunning) {
    logger.warn("Start triggered with server already running");
    res.status(503).json({ error: "Server already running." });
  } else if (serverInfo.serverState.operationPending != "none") {
    logger.warn(
      `Server Start triggered, while ${serverInfo.serverState.operationPending} pending.`,
    );
    res.status(503).json({
      error: `Another Operation is Pending: ${serverInfo.serverState.operationPending}`,
    });
  }
});

/**
 * @apiDescription Pause round
 *
 * @api {get} /control/pause
 * @apiVersion 1.0
 * @apiName Pause
 * @apiGroup Control
 *
 * @apiSuccess {boolean} success
 * @apiSuccessExample {json}
 *     HTTP/1.1 200 OK
 *     { "success": true }
 * @apiError {string} error
 * @apiErrorExample {json}
 *     HTTP/1.1 503 Service Unavailable
 *     { "error": "Pause not possible" }
 */
router.get("/control/pause", (req, res) => {
  if (
    serverInfo.serverState.serverRunning &&
    serverInfo.serverState.operationPending == "none"
  ) {
    controlEmitter.emit("exec", "pause", "start");
    logger.verbose("Pausing round.");
    sf.executeRcon("mp_pause_match")
      .then((answer) => {
        // Server only sends empty answer on success.
        serverInfo.pause = true;
        controlEmitter.emit("exec", "pause", "end");
        res.json({ success: true });
      })
      .catch((err) => {
        logger.info(`Pausing failed. Rcon error: ${err.message}`);
        controlEmitter.emit("exec", "pause", "end");
        res.status(503).json({ error: `rcon error` });
      });
  } else if (!serverInfo.serverState.serverRunning) {
    logger.warn("Pause triggered, although server not running");
    res.status(503).json({ error: "Server not running." });
  } else if (serverInfo.serverState.operationPending != "none") {
    logger.warn(
      `Pause triggered, while ${serverInfo.serverState.operationPending} pending.`,
    );
    res.status(503).json({
      error: `Another Operation is Pending: ${serverInfo.serverState.operationPending}`,
    });
  }
});

/**
 * @apiDescription Resume round
 *
 * @api {get} /control/unpause
 * @apiVersion 1.0
 * @apiName Unpause
 * @apiGroup Control
 *
 * @apiSuccess {boolean} success
 * @apiSuccessExample {json}
 *     HTTP/1.1 200 OK
 *     { "success": true }
 * @apiError {string} error
 * @apiErrorExample {json}
 *     HTTP/1.1 503 Service Unavailable
 *     { "error": "Unpause not possible" }
 */
router.get("/control/unpause", (req, res) => {
  if (
    serverInfo.serverState.serverRunning &&
    serverInfo.serverState.operationPending == "none"
  ) {
    controlEmitter.emit("exec", "pause", "start");
    logger.verbose("Resuming round.");
    sf.executeRcon("mp_unpause_match")
      .then((answer) => {
        // Server only sends empty answer on success.
        serverInfo.pause = false;
        controlEmitter.emit("exec", "pause", "end");
        res.json({ success: true });
      })
      .catch((err) => {
        logger.info(`Unpausing failed. Rcon error: ${err}`);
        controlEmitter.emit("exec", "pause", "end");
        res.status(503).json({ error: `RCON Error: ${err.toString()}` });
      });
  } else if (!serverInfo.serverState.serverRunning) {
    logger.warn("Unpause triggered, although server not running");
    res.status(503).json({ error: "Server not running." });
  } else if (serverInfo.serverState.operationPending != "none") {
    logger.warn(
      `Unpause triggered, while ${serverInfo.serverState.operationPending} pending.`,
    );
    res.status(503).json({
      error: `Another Operation is Pending: ${serverInfo.serverState.operationPending}`,
    });
  }
});

/**
 * @apiDescription Stop CS:GO Server
 *
 * @api {get} /control/stop
 * @apiVersion 1.0
 * @apiName Stop
 * @apiGroup Control
 *
 * @apiSuccess {boolean} success
 * @apiSuccessExample {json}
 *     HTTP/1.1 200 OK
 *     { "success": true }
 * @apiError {string} error
 * @apiErrorExample {json}
 *     HTTP/1.1 503 Service Unavailable
 *     { "error": "Server not running" }
 */
router.get("/control/stop", (req, res) => {
  if (
    serverInfo.serverState.serverRunning &&
    serverInfo.serverState.operationPending == "none"
  ) {
    controlEmitter.emit("exec", "stop", "start");
    logger.verbose("sending quit.");
    sf.executeRcon("quit")
      .then((answer) => {
        if (answer.indexOf("CHostStateMgr::QueueNewRequest( Quitting") != -1) {
          // CHostStateMgr::QueueNewRequest( Quitting, 8 )
          // TODO: find out if command quit can fail.
          serverInfo.serverState.serverRunning = false;
          serverInfo.serverState.authenticated = false;
          serverInfo.reset();
          if (cfg.type == "docker") {
            exec(
              `docker compose -f ${cfg.dockerfile} down`,
              (error, stdout, stderr) => {
                if (error) {
                  logger.error(`exec error: ${error}, ${stderr}`);
                } else {
                  logger.verbose("Docker container stopped.");
                }
              },
            );
          }
          res.json({ success: true });
        } else {
          res.status(501).json({ error: `RCON response not correct.` });
          logger.warn(
            "Stopping the server failed - rcon command not successful",
          );
        }
        controlEmitter.emit("exec", "stop", "end");
      })
      .catch((err) => {
        logger.error("Stopping server Failed: " + err);
        res.status(501).json({ error: `RCON Error: ${err.toString()}` });
        controlEmitter.emit("exec", "stop", "end");
      });
  } else if (!serverInfo.serverState.serverRunning) {
    logger.warn("Stop triggered, although server not running");
    res.status(503).json({ error: "Server not running." });
  } else if (serverInfo.serverState.operationPending != "none") {
    logger.warn(
      `Stop triggered, while ${serverInfo.serverState.operationPending} pending.`,
    );
    res.status(503).json({
      error: `Another Operation is Pending: ${serverInfo.serverState.operationPending}`,
    });
  }
});

/**
 * @apiDescription Kill CS:GO Server Process in case no RCON connection.
 *
 * @api {get} /control/kill
 * @apiVersion 1.0
 * @apiName Kill
 * @apiGroup Control
 *
 * @apiSuccess {boolean} success
 * @apiSuccessExample {json}
 *     HTTP/1.1 200 OK
 *     { "success": true }
 * @apiError {string} error
 * @apiErrorExample {json}
 *     HTTP/1.1 501 Service Unavailable
 *     { "error": "Could not find csgo server process" }
 */
router.get("/control/kill", (req, res) => {
  let resetState = () => {
    // reset API-State
    serverInfo.serverState.serverRunning = false;
    serverInfo.serverState.authenticated = false;
    serverInfo.serverState.serverRcon = undefined;
  };
  exec("/bin/ps -A |grep cs2", (error, stdout, stderr) => {
    if (error) {
      logger.info("No running server found, resetting state.");
      resetState();
      res.json({ success: true });
    } else if (stdout.match(/cs2/) != null) {
      if (cfg.type == "local") {
        let pid = stdout.split(/\s+/)[1];
        exec(`/bin/kill ${pid}`, (error, stdout, stderr) => {
          if (error) {
            logger.warn(
              `Server process could not be killed: ${error}: ${stderr}`,
            );
            res
              .status(501)
              .json({ error: "Could not kill csgo server process" });
          } else {
            resetState();
            logger.verbose("Server process killed.");
            res.json({ success: true });
          }
        });
      } else if (cfg.type == "docker") {
        exec(
          `docker compose -f ${cfg.dockerfile} down`,
          (error, stdout, stderr) => {
            if (error) {
              logger.error(
                `Could not stop Docker container: ${error}, ${stderr}`,
              );
              res
                .status(501)
                .json({ error: "Could not kill csgo server process" });
            } else {
              logger.verbose("Docker container stopped.");
              resetState();
              res.json({ success: true });
            }
          },
        );
      }
    } else {
      logger.info("No server process to kill found.");
    }
  });
});

/**
 * @apiDescription Update CS:GO Server
 *
 * @api {get} /control/update
 * @apiVersion 1.0
 * @apiName Update
 * @apiGroup Control
 *
 * @apiSuccess {boolean} success
 * @apiSuccessExample {json}
 *     HTTP/1.1 200 OK
 *     { "success": true }
 * @apiError {string} error
 * @apiErrorExample {json}
 *     HTTP/1.1 501 Internal Server Error
 *     { "error": "Update could not be started." }
 */
router.get("/control/update", (req, res) => {
  if (
    !serverInfo.serverState.serverRunning &&
    serverInfo.serverState.operationPending == "none"
  ) {
    controlEmitter.emit("exec", "update", "start");
    let updateSuccess = false;
    logger.verbose("Updating Server.");
    let updateProcess = pty.spawn(cfg.steamCommand, [
      `+runscript ${cfg.updateScript}`,
    ]);

    updateProcess.on("data", (data) => {
      logger.debug(data);
      if (reportUpdateProgress(data)) {
        updateSuccess = true;
      }
    });

    if (updateProcess) {
      if (cfg.webSockets) {
        res.json(`{ "success": true }`);
        updateProcess.once("close", (code) => {
          if (!updateSuccess) {
            logger.warn(`Update exited without success. Exit code: ${code}`);
            controlEmitter.emit("progress", "Update failed!", 100);
            controlEmitter.emit("exec", "update", "fail");
          }
        });
      } else {
        updateProcess.once("close", (code) => {
          if (updateSuccess) {
            res.json({ success: true });
          } else {
            logger.warn(`Update exited without success. Exit code: ${code}`);
            res.status(501).json({ error: "Update was not successful" });
          }
          controlEmitter.emit("exec", "update", "end");
        });
      }
    } else {
      logger.error("Update could not be started.");
      res.status(501).json({ error: "Update could not be started." });
      controlEmitter.emit("exec", "update", "end");
    }
  } else if (serverInfo.serverState.serverRunning) {
    logger.warn("Update triggered, while server running.");
    res.status(503).json({ error: "Server is running - stop before updating" });
  } else if (serverInfo.serverState.operationPending != "none") {
    logger.warn(
      `Update triggered, while ${serverInfo.serverState.operationPending} pending`,
    );
    res.status(503).json({
      error: `Another Operation is Pending: ${serverInfo.serverState.operationPending}`,
    });
  }
});

// change game_mode
/**
 * @apiDescription Change Game Mode
 *
 * @api {post} /control/changeGameMode
 * @apiVersion 1.0
 * @apiName changeGameMode
 * @apiGroup Control
 *
 * @apiParam {String="casual","competitive","wingman","retakes","rush","armsrace","demolition","deathmatch","custom","cooperative","coopmission","skirmish","survival"} mode
 * @apiParam {string|number}  map     name, title or workshopID of a map.
 * @apiParam {boolean}     [reload=true]  if the map is reloaded after the gamemode change.
 * @apiParamExample {json} GameMode-example
 *    { "mode": "wingman", "reload": false }
 *
 * @apiSuccess {boolean} success
 * @apiSuccessExample {json}
 *    HTTP/1.1 200 OK
 *   { "success": true }
 * @apiError {string} error
 * @apiErrorExample {json}
 *   HTTP/1.1 501 Internal Server Error
 *  { "error": "RCON error: Unable to write to socket" }
 */
router.get("/control/changeGameMode", async (req, res) => {
  const { mode, map, reload } = req.query;

  let values;
  try {
    values = resolveGameMode(mode);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  try {
    if (serverInfo.serverState.operationPending != "none") {
      throw new ApiError(
        503,
        `Another Operation is Pending: ${serverInfo.serverState.operationPending}`,
      );
    }
    await sf.executeRcon(
      `game_type ${values.game_type}; game_mode ${values.game_mode}`,
    );

    if (map) {
      await changeMap(map);
    } else if (String(reload) !== "false") {
      if (!serverInfo.map)
        throw new ApiError(409, "Current map unknown, cannot reload");
      await changeMap(serverInfo.map, true);
    }

    serverInfo.gameMode = mode;
    res.json({ success: true });
  } catch (err) {
    res.status(err.status ?? 500).json({ error: err.message });
  }
});

// change map
/**
 * @apiDescription Change Map
 *
 * @api {get} /control/changemap
 * @apiVersion 1.0
 * @apiName changemap
 * @apiGroup Control
 *
 * @apiParam {string/int} map  name, title or workshopID of a map.
 * @apiParamExample {string} Map-example
 *     cs_italy
 *
 * @apiSuccess {boolean} success
 * @apiSuccessExample {json}
 *     HTTP/1.1 200 OK
 *     { "success": true }
 * @apiError {string} error
 * @apiErrorExample {json}
 *     HTTP/1.1 501 Internal Server Error
 *     { "error": "RCON error: Unable to write to socket" }
 */
router.get("/control/changemap", (req, res) => {
  changeMap(req.query.map)
    .then(() => res.json({ success: true }))
    .catch((err) => res.status(err.status ?? 500).json({ error: err.message }));
});

/**
 * @apiDescription Reload availbale maps from server.
 *
 * @api {get} /control/reloadMaplist
 * @apiVersion 1.0
 * @apiName reloadMaplist
 * @apiGroup Control
 *
 * @apiSuccess {boolean} success
 * @apiSuccessExample {json}
 *     HTTP/1.1 200 OK
 *     { "success": true }
 */
router.get("/control/reloadMaplist", (req, res) => {
  sf.reloadMaplist()
    .then((answer) => {
      res.json(answer);
    })
    .catch((err) => {
      res.json(err.message);
    });
});

/**
 * @apiDescription Process rcon requests
 *
 * @api /rcon
 * @apiVersion 1.0
 * @apiName Rcon
 * @apiGroup Rcon
 *
 * @apiParam {string} message RCON Command to execute.
 * @apiParamExample {string}
 *     'mp_limitteams 0'
 *
 * @apiSuccess {string} answer Servers answer string to RCON request
 * @apiSuccessExample {string}
 *     "mp_maxrounds" = "30" ( def. "0" ) min. 0.000000 game notify replicated          - max number of rounds to play before server changes maps
 *     L 11/06/2020 - 19:05:14: rcon from "127.0.0.1:54598": command "mp_maxrounds"
 * @apiError {string} errortext
 * @apiErrorExample {string}
 *     'Error, check server logs for details.'
 */
router.get("/rcon", (req, res) => {
  var message = req.query.message;
  res.set("Content-Type", "text/plain");
  sf.executeRcon(message)
    .then((answer) => {
      res.send(answer);
    })
    .catch((err) => {
      res.status(501).send("Error, check server logs for details.");
      logger.error(err);
    });
});
// ------------------------ END V1.0 ---------------------------- //

module.exports = router;
