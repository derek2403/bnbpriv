#!/bin/sh
D=/private/tmp/claude-501/snap-design/c-objects
S=$D/_src
{
  printf '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>SNAP! · Direction C · Toy objects</title>\n<style>\n'
  cat $S/1-tokens.css $S/2-components.css $S/3-objects.css $S/4-app.css
  printf '</style>\n</head>\n'
  cat $S/5-body-a.html $S/6-body-b.html $S/7-body-c.html
  printf '<script>\n'
  cat $S/8-script.js
  printf '</script>\n</body>\n</html>\n'
} > $D/index.html
wc -c $D/index.html
