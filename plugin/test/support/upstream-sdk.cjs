// Paseo's plugin SDK as upstream ships it: the fork's, less the one runtime value the fork's seams add.
const { PLUGIN_TURN_CUT_CAUSE, ...upstream } = require("@getpaseo/plugin/server");
module.exports = upstream;
