// To name the source line of a log call, tslog reads the whole running file and
// looks for a source map. In the packaged executable that file is Klex itself,
// about 150 MB, and it has no map. tslog skips this only if NODE_ENV is set to
// production at run time; the build inlines that value, so the check misses it.
process.env.TSLOG_SOURCE_MAPS ||= 'off';

export {};
