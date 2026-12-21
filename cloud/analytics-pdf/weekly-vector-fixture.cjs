'use strict';
// Fixed artificial fixture shared by CI and the manually approved cloud test.
function weeklyFixture(){return JSON.parse(JSON.stringify(require('./weekly-cloud-fixture.json')));}
module.exports={weeklyFixture};
