'use strict';
module.exports = {
  ...require('./parser'),
  ...require('./writer'),
  ...require('./anonymize'),
  ...require('./validate'),
  dictionary: require('./dictionary'),
};
