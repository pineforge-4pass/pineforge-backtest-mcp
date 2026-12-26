`tv_trades.csv` is made: five invented trades in the form of TradingView's "List of trades" export, with its
BOM, exit rows before entry rows, and no final newline.

`xlsx.ts` builds Strategy Tester report workbooks for the tests. TradingView does not
document the XLSX layout; the builder follows what its report shows: the sheets
Performance, Trades analysis, Risk performance ratios, List of trades and Properties; the
List of trades header equal to the CSV's, with "Date and time" as an Excel date serial in a
date format; Properties as name/value rows under the sections Date range, Symbol info,
Strategy inputs and Strategy properties.
