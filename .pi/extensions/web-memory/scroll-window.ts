/**
 * 滚动窗口：只保存偏移，行数与总数在每次操作时传入（终端高度可变）。
 * 供搜索记录浏览器与记忆浏览器等全屏列表组件共用。
 */

export class ScrollWindow {
	private offset = 0;

	reveal(index: number, rows: number, total: number): void {
		if (index < this.offset) this.offset = index;
		if (index >= this.offset + rows) this.offset = index - rows + 1;
		this.clamp(rows, total);
	}

	scrollUp(rows: number, total: number): void {
		this.offset -= 1;
		this.clamp(rows, total);
	}

	scrollDown(rows: number, total: number): void {
		this.offset += 1;
		this.clamp(rows, total);
	}

	end(rows: number, total: number): void {
		this.offset = total - rows;
		this.clamp(rows, total);
	}

	reset(): void {
		this.offset = 0;
	}

	top(): number {
		return this.offset;
	}

	clamp(rows: number, total: number): void {
		this.offset = Math.max(0, Math.min(this.offset, Math.max(0, total - rows)));
	}
}
