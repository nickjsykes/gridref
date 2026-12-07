"""The two Cumbria NNR teams and their reserves (NE NNR REF_CODE -> short name).

Shared by the build scripts. The app keeps its own copy (TEAMS in app.js, no build step):
change both together. Southern seven chosen by Nick 27 Oct 2026, Great Asby Scar added and northern nine 7 Dec 2026 (Clawthorpe Fell is not theirs).
"""
TEAMS = {
    "south": {
        "1006114": "Walney", "1006954": "Duddon", "1006126": "Roudsea", "1006058": "Gait Barrows",
        "1006067": "Hallsenna", "1006018": "Blelham Bog", "1006111": "North Fen", "1006751": "Great Asby",
    },
    "north": {
        "1460454": "Bolton Fell", "1006039": "Cliburn Moss", "1006054": "Finglandrigg",
        "1006063": "Gowk Bank", "1006075": "High Leys", "1006765": "Sandybeck", "1006134": "South Solway",
        "1006141": "Tarn Moss", "1006146": "Thornhill",
    },
}
ALL = [code for team in TEAMS.values() for code in team]
