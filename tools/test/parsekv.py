"""スプシ「塾ツール同期用」の sync_kv_* シートの中身（A列を上から読んだJSON）を、{キー:{v,t}} のJSONにする。
使い方: python3 tools/test/parsekv.py <読んだ結果.json> <出力.json>
読んだ結果は {"values":[["data"],["…"],…]} の形（Google Sheets の values.get の返り値）。
出力には生徒・先生のデータが入るので、リポジトリの外に置くこと。"""
import json, sys
raw = open(sys.argv[1], encoding='utf-8').read(); o = json.loads(raw[raw.index('{'):])
s = ''.join(v[0] for v in o['values'][1:] if v); kv = json.loads(s)['kv']
json.dump(kv, open(sys.argv[2], 'w'), ensure_ascii=False)
for k, v in kv.items(): print(k, v.get('t'), len(v['v']) if isinstance(v.get('v'), str) else v.get('v'))
