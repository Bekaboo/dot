describe('[plugin][intro]', function()
  local shortmess
  local has_ui
  local buf

  before_each(function()
    shortmess = vim.go.shortmess
    has_ui = vim.g.has_ui
    vim.g.has_ui = true
    vim.opt.shortmess:remove('I')
    vim.g.loaded_intro = nil
    package.loaded['my.plugin.intro'] = nil
    vim.cmd.enew()
    buf = vim.api.nvim_get_current_buf()
  end)

  after_each(function()
    vim.api.nvim_del_augroup_by_name('my.intro')
    vim.api.nvim_buf_clear_namespace(
      buf,
      vim.api.nvim_create_namespace('NvimIntro'),
      0,
      -1
    )
    vim.bo[buf].modifiable = true
    vim.bo[buf].modified = false
    vim.go.shortmess = shortmess
    vim.g.has_ui = has_ui
    vim.g.loaded_intro = nil
    package.loaded['my.plugin.intro'] = nil
  end)

  it(
    'shows and clears a greeting without changing buffers or windows',
    function()
      vim.bo[buf].modifiable = false
      local buffers = vim.api.nvim_list_bufs()
      local windows = vim.api.nvim_list_wins()
      require('my.plugin.intro')
      vim.api.nvim_exec_autocmds('UIEnter', {})

      local ns = vim.api.nvim_create_namespace('NvimIntro')
      local marks =
        vim.api.nvim_buf_get_extmarks(buf, ns, 0, -1, { details = true })
      assert.are.equal(1, #marks)
      local greeting = {}
      for _, line in ipairs(marks[1][4].virt_lines) do
        for _, chunk in ipairs(line) do
          greeting[#greeting + 1] = chunk[1]
        end
      end
      assert.is_truthy(table.concat(greeting):find('Neovim ::', 1, true))
      assert.are.same({ '' }, vim.api.nvim_buf_get_lines(buf, 0, -1, false))
      assert.is_false(vim.bo[buf].modified)
      assert.are.same(buffers, vim.api.nvim_list_bufs())
      assert.are.same(windows, vim.api.nvim_list_wins())

      vim.api.nvim_exec_autocmds('InsertEnter', {})
      assert.are.same({}, vim.api.nvim_buf_get_extmarks(buf, ns, 0, -1, {}))
      assert.is_true(vim.api.nvim_buf_is_valid(buf))
      assert.are.same({ '' }, vim.api.nvim_buf_get_lines(buf, 0, -1, false))
    end
  )

  it('does not decorate existing buffer content', function()
    vim.api.nvim_buf_set_lines(buf, 0, -1, false, { 'existing content' })
    require('my.plugin.intro')
    vim.api.nvim_exec_autocmds('UIEnter', {})

    local ns = vim.api.nvim_create_namespace('NvimIntro')
    assert.are.same({}, vim.api.nvim_buf_get_extmarks(buf, ns, 0, -1, {}))
    assert.are.same(
      { 'existing content' },
      vim.api.nvim_buf_get_lines(buf, 0, -1, false)
    )
  end)

  it('does not show a greeting after a dismissal before UIEnter', function()
    require('my.plugin.intro')
    vim.api.nvim_exec_autocmds('SessionLoadPost', {})
    vim.api.nvim_exec_autocmds('UIEnter', {})

    local ns = vim.api.nvim_create_namespace('NvimIntro')
    assert.are.same({}, vim.api.nvim_buf_get_extmarks(buf, ns, 0, -1, {}))
  end)
end)
